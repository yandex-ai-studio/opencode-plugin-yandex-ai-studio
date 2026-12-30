/**
 * The interface part of the plugin outside OpenCode: what it shows when the
 * server part sends an event, read from a fake context. The real interface
 * is covered by the tests in `test/integration/tui`; these run in milliseconds.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import tui from "../../src/tui/index.js"
import { DEFAULT_PROVIDER_ID, QUOTA_WARN_PERCENT, type AnalyticsReport, type DebugReport } from "../../src/rpc.js"
import { SETTLE } from "../../src/tui/folder.js"
import { authSucceededMessage, authWaitingMessage, limitReachedMessage, NO_SIGN_IN } from "../../src/tui/text.js"
import { fakeTuiContext, startInterfacePart, type FakeTuiContext } from "./helpers/fake-tui-context.js"

const TITLE = "Yandex AI Studio"
/** Unix seconds; a fixed moment, so the message of success can be compared. */
const EXPIRES_AT = Date.UTC(2026, 11, 11, 14, 30) / 1000
const fiveMinutes = 5 * 60_000
/** A model of the provider of the plugin, as the prompt tells the selected model. */
const OUR_MODEL = { providerID: DEFAULT_PROVIDER_ID, modelID: "gpt://b1gfolder000000000/aliceai-llm-flash/latest" }
/** A model of another provider of OpenCode. */
const OTHER_MODEL = { providerID: "opencode", modelID: "big-pickle" }
/** The route of a session. */
const SESSION = { type: "session", sessionID: "ses_123" }
/** A report of the `debug` method with the common values, for the window of `/yc-debug`. */
const debugReport = (): DebugReport => ({
  options: { folderId: "b1gfolder000000000" },
  subscription: { folder: { id: "b1gfolder000000000", source: "option" } },
  token: { state: "valid", refreshing: false, preview: "t0ken-…(31)", browserSignIns: 0 },
  models: { total: 13, configured: 2, remote: 11, fromSavedList: false },
  usage: { planType: "pro", primaryPercent: 29, secondaryPercent: 35, limitReached: false },
  plugin: { version: "1.4.5", update: { state: "local", path: "/repo" } },
  log: { file: "/tmp/opencode-yandex-ai-studio.log", level: "INFO" },
})

describe("the interface part of the plugin", () => {
  let fake: FakeTuiContext
  let stop: () => void

  beforeEach(async () => {
    fake = fakeTuiContext()
    stop = await startInterfacePart(fake, tui)
  })
  afterEach(() => {
    // Every event the test sent has to be one the contract allows.
    expect(fake.contractViolations).toEqual([])
    stop()
  })

  /** The event of the server part about the quota: the short window, and the week at 35%. */
  const quota = (primaryPercent: number, changes: Record<string, unknown> = {}) =>
    fake.emit("usage.updated", { planType: "pro", primaryPercent, secondaryPercent: 35, limitReached: false, ...changes })

  /** Starts the part again, with the given answers of the server part. */
  const restart = async (answers: Record<string, (input: never) => unknown>, options: { drawDialogs?: boolean; rows?: number; width?: number } = {}) => {
    stop()
    fake = fakeTuiContext(options)
    Object.assign(fake.answers, answers)
    stop = await startInterfacePart(fake, tui)
  }

  /** Puts a session on the screen, on the given model — the model of the plugin unless another is given. */
  const session = (model: { providerID: string; modelID: string } = OUR_MODEL) => {
    fake.screen.route(SESSION)
    fake.screen.models([OTHER_MODEL, OUR_MODEL])
    fake.screen.select(model)
  }

  /** A sentence as it is on the window: the renderer wraps lines, so the spaces may be line breaks. */
  const wrapped = (sentence: string) => new RegExp(sentence.split(" ").join("\\s+"))

  /** Waits until the indicator in the footer shows the text. */
  const footerBecomes = async (expected: string, limitMs = 3_000) => {
    const limit = Date.now() + limitMs
    while (Date.now() < limit) {
      if ((await fake.promptFooter()) === expected) return
      await Bun.sleep(20)
    }
    throw new Error(`the footer did not show "${expected}" within ${limitMs} ms`)
  }

  /** Waits until the row under the prompt input shows the indicator of a state without a sign-in. */
  const indicatorShown = async () => {
    for (let i = 0; i < 200 && !(await fake.promptFooter()).startsWith("YC["); i++) await Bun.sleep(20)
    return fake.promptFooter()
  }

  test("nothing is shown before the server part says anything", async () => {
    expect(fake.toasts).toEqual([])
    expect(fake.notifications).toEqual([])
    expect(await fake.promptFooter()).toBe("")
  })

  describe("sign-in through the browser", () => {
    /** The server part announces the browser: it is open for the sign-in. */
    const browser = (changes: Record<string, unknown> = {}) => fake.emit("auth.stage", { stage: "browser", timeoutMs: fiveMinutes, ...changes })

    test("waiting brings a warning, a notification, the window of the sign-in, and the indicator in the footer", async () => {
      browser()

      expect(fake.toasts).toEqual([{ title: TITLE, message: authWaitingMessage(fiveMinutes), variant: "warning" }])
      expect(fake.notifications).toEqual([
        {
          title: "OpenCode is waiting for a sign-in to Yandex AI Studio",
          message: "A browser is open for you to sign in to Yandex AI Studio",
          notification: { when: "always" },
        },
      ])
      expect(fake.dialogOpen()).toBe(true)
      expect(await fake.promptFooter()).toBe("YC[AUTH…]")
    })

    test("the sign-in succeeded: the window closes, a success message stays for three seconds, and the indicator is gone", async () => {
      browser()
      // The stage closes the window in every window of OpenCode; the event of the success follows.
      fake.emit("auth.stage", { stage: "closed" })
      fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })

      expect(fake.dialogOpen()).toBe(false)
      expect(fake.toasts[1]).toEqual({
        title: TITLE,
        message: authSucceededMessage(EXPIRES_AT),
        variant: "success",
        duration: 3_000,
      })
      expect(await fake.promptFooter()).toBe("")
    })

    test("the sign-in failed while the window was open: the window stays with the reason, and no toast repeats it", async () => {
      browser()
      // The stage with the reason comes first; the event of the failure follows.
      fake.emit("auth.stage", { stage: "error", reason: "The sign-in window was closed", timedOut: false })
      fake.emit("auth.failed", { reason: "The sign-in window was closed", timedOut: false, cancelled: false })

      expect(fake.dialogOpen()).toBe(true)
      // Only the warning about the browser.
      expect(fake.toasts).toHaveLength(1)
      expect(fake.notifications).toHaveLength(1)
      expect(await fake.promptFooter()).toBe("")
    })

    test("the sign-in failed while no window was open: an error message, as before", () => {
      // A failure before the browser opened (here: the sign-in server did not answer) leaves the window closed.
      fake.emit("auth.failed", { reason: "The sign-in server did not answer", timedOut: false, cancelled: false })

      expect(fake.toasts).toEqual([{ title: TITLE, message: "The sign-in server did not answer", variant: "error" }])
    })

    test("the user stopped the sign-in (the window was closed in some window of OpenCode): there is nothing to report", async () => {
      browser()
      fake.emit("auth.stage", { stage: "closed", cancelled: true })
      fake.emit("auth.failed", { reason: "The sign-in was cancelled", timedOut: false, cancelled: true })

      expect(fake.dialogOpen()).toBe(false)
      expect(fake.toasts).toHaveLength(1)
      expect(fake.notifications).toHaveLength(1)
      expect(await fake.promptFooter()).toBe("")
    })

    test("a sign-in that ran out of time also brings a notification", () => {
      fake.emit("auth.failed", { reason: "Timed out", timedOut: true, cancelled: false })

      expect(fake.notifications).toEqual([
        {
          title: "Could not sign in to Yandex AI Studio",
          message: "The browser sign-in was not completed in time",
          notification: { when: "always" },
        },
      ])
    })

    test("while the sign-in is waited for, the indicator keeps its place over the quota", async () => {
      fake.emit("usage.updated", { planType: "pro", primaryPercent: 29, secondaryPercent: 35, limitReached: false })
      browser()

      expect(await fake.promptFooter()).toBe("YC[AUTH…]")
    })

    test("while the account of the token is loaded, and while its request is asked again, the indicator keeps saying that the sign-in is not over", async () => {
      fake.emit("usage.updated", { planType: "pro", primaryPercent: 29, secondaryPercent: 35, limitReached: false })
      fake.emit("auth.stage", { stage: "account" })
      expect(await fake.promptFooter()).toBe("YC[AUTH…]")
      fake.emit("auth.stage", { stage: "retry", reason: "The subscriptions did not answer" })
      expect(await fake.promptFooter()).toBe("YC[AUTH…]")
    })
  })

  describe("the window of the sign-in", () => {
    /** The server part announces the browser: it is open for the sign-in. */
    const browser = (changes: Record<string, unknown> = {}) => fake.emit("auth.stage", { stage: "browser", timeoutMs: fiveMinutes, ...changes })
    /**
     * Counts the asks of the interface part to close the window in every
     * window of OpenCode (the user closed it here), and answers them as the
     * server part does: with the stage afterwards.
     */
    const closes = (answer: Record<string, unknown> = { stage: "closed", cancelled: true }) => {
      let asked = 0
      fake.answers.close = () => {
        asked++
        return answer
      }
      return () => asked
    }
    /** Waits until the window of the sign-in is open or closed, as asked. */
    const dialogBecomes = async (open: boolean, limitMs = 3_000) => {
      const limit = Date.now() + limitMs
      while (Date.now() < limit) {
        if (fake.dialogOpen() === open) return
        await Bun.sleep(20)
      }
      throw new Error(`the window of the sign-in did not become ${open ? "open" : "closed"} within ${limitMs} ms`)
    }

    test("the end of an attempt asks the stage anew: a window closed in a window of another server of OpenCode is closed here too, and the indicator follows", async () => {
      // The stage is shared by every server of OpenCode through the storage,
      // but the event `auth.stage` travels within one server: this window
      // gets none for a stage another server wrote.
      let stage: Record<string, unknown> = { stage: "browser", timeoutMs: fiveMinutes }
      let state: Record<string, unknown> = { state: "interactive" }
      const asked = { stage: 0 }
      fake.answers.stage = () => {
        asked.stage++
        return stage
      }
      fake.answers.status = () => state
      browser()
      expect(fake.dialogOpen()).toBe(true)
      await footerBecomes("YC[AUTH…]")

      // The user closed the window in a window of another server of
      // OpenCode. The copy of this server reports that the sign-in was
      // stopped there.
      stage = { stage: "closed", cancelled: true }
      state = { state: "signed-out" }
      fake.emit("auth.failed", { reason: "The sign-in was cancelled in another window of OpenCode", timedOut: false, cancelled: true })
      await dialogBecomes(false)
      expect(asked.stage).toBe(1)
      // The indicator no longer says that a browser is open.
      await footerBecomes("YC[SIGN IN]")
      expect(fake.toasts).toHaveLength(1)
    })

    test("a sign-in that succeeded asks the stage anew too", async () => {
      let stage: Record<string, unknown> = { stage: "browser", timeoutMs: fiveMinutes }
      fake.answers.stage = () => stage
      browser()
      expect(fake.dialogOpen()).toBe(true)

      // The stage of the closed window was written by another server; the copy of this one reports the sign-in.
      stage = { stage: "closed" }
      fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })
      await dialogBecomes(false)
    })

    test("an answer of the stage that comes after an event of a newer stage is dropped: the window the event opened stays open", async () => {
      // `/yc-auth` asks the stage at the start of its attempt (`yandex-auth.changed`). The answer tells of the time
      // before the attempt, and the event of the stage the attempt opened can come first (seen live on OpenCode 2.5.1).
      const answer = Promise.withResolvers<Record<string, unknown>>()
      fake.answers.stage = () => answer.promise
      fake.emit("yandex-auth.changed", {})
      fake.emit("auth.stage", { stage: "retry", reason: "The subscriptions did not answer" })
      expect(fake.dialogOpen()).toBe(true)
      await Bun.sleep(20)
      answer.resolve({ stage: "closed" })
      await Bun.sleep(50)
      expect(fake.dialogOpen()).toBe(true)

      // An answer that no event overtook is applied as before.
      fake.answers.stage = () => ({ stage: "closed" })
      fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })
      await dialogBecomes(false)
    })

    test("the event about the browser opens the window, and the end of the attempt closes it; the server part is not asked to close it", async () => {
      const asked = closes()
      browser()
      expect(fake.dialogOpen()).toBe(true)
      expect(fake.dialogSize()).toBe("medium")

      // The sign-in succeeded: the stage closes the window in every window of OpenCode.
      fake.emit("auth.stage", { stage: "closed" })
      expect(fake.dialogOpen()).toBe(false)
      expect(asked()).toBe(0)
    })

    test("a failed attempt leaves the window open with the reason, until the user closes it", () => {
      const asked = closes({ stage: "closed" })
      browser()
      fake.emit("auth.stage", { stage: "error", reason: "The browser sign-in was not completed", timedOut: true })
      fake.emit("auth.failed", { reason: "The browser sign-in was not completed", timedOut: true, cancelled: false })
      expect(fake.dialogOpen()).toBe(true)
      expect(asked()).toBe(0)

      // The user closes the window: the server part is told, and the stage closes it everywhere.
      fake.closeDialog()
      expect(fake.dialogOpen()).toBe(false)
      expect(asked()).toBe(1)
    })

    test("Esc closes the window, and that is told to the server part: the window closes in every window of OpenCode, cancelling the sign-in", () => {
      const asked = closes()
      browser()

      fake.closeDialog()
      expect(fake.dialogOpen()).toBe(false)
      expect(asked()).toBe(1)
    })

    /** Waits until the window that is open has registered its own keys (the list of folders is drawn). */
    const keysReady = async () => {
      for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
      expect(fake.commands.some((command) => command.bind === "enter")).toBe(true)
    }

    test("the account has several folders: the window offers them, the arrow keys move, and enter tells the chosen folder to the server part", async () => {
      const asked: string[] = []
      await restart(
        {
          choose: (input: { folderId: string }) => {
            asked.push(input.folderId)
            return { accepted: true }
          },
        },
        { drawDialogs: true, rows: 16 },
      )
      browser()
      // The texts of the sign-in fit the small dialog; the list of folders needs the wide one.
      expect(fake.dialogSize()).toBe("medium")
      // The names have not come yet: the window offers the ids.
      fake.emit("auth.stage", {
        stage: "choose",
        folders: [
          { id: "folder-a", cloudId: "cloud-a" },
          { id: "folder-b", cloudId: "cloud-b" },
        ],
      })
      expect(fake.dialogSize()).toBe("large")
      await keysReady()

      // The first folder is under the cursor; down moves to the second one, and enter chooses it.
      expect(await fake.press("down")).toBe(true)
      expect(await fake.press("enter")).toBe(true)
      expect(asked).toEqual(["folder-b"])
      // The choice was taken: nothing is said, and the window stays until the stage closes it.
      expect(fake.toasts).toHaveLength(1)
      expect(fake.dialogOpen()).toBe(true)
      const text = (await fake.dialogText()).join("\n")
      expect(text).toContain("The account has several folders.")
      expect(text).toMatch(wrapped("The names come from Yandex Cloud when it answers; the ids are always there."))
      expect(text).toMatch(/❯ folder-b\s+cloud-b/)
      expect(text).toContain("enter choose")

      // The names came: the stage is written anew, and the window offers them.
      fake.emit("auth.stage", {
        stage: "choose",
        folders: [
          { id: "folder-a", cloudId: "cloud-a", name: "Folder A", cloudName: "Cloud A" },
          { id: "folder-b", cloudId: "cloud-b", name: "Folder B", cloudName: "Cloud B" },
        ],
      })
      // The sign-in ends with the chosen folder: the stage closes the window as ever.
      fake.emit("auth.stage", { stage: "closed" })
      expect(fake.dialogOpen()).toBe(false)
    })

    test("a folder the server part does not take is said so", async () => {
      await restart(
        { choose: () => ({ accepted: false, reason: "the sign-in is not choosing a folder any more" }) },
        { drawDialogs: true, rows: 16 },
      )
      browser()
      fake.emit("auth.stage", { stage: "choose", folders: [{ id: "folder-a", cloudId: "cloud-a" }] })
      await keysReady()
      await fake.press("enter")
      expect(fake.toasts.at(-1)).toEqual({
        title: TITLE,
        message: "The folder was not taken: the sign-in is not choosing a folder any more.",
        variant: "error",
      })
    })

    test("the window says that a browser is open for the sign-in to Yandex AI Studio", async () => {
      await restart({}, { drawDialogs: true })
      browser()

      const text = (await fake.dialogText()).join("\n")
      expect(text).toContain("Yandex AI Studio: sign-in")
      expect(text).toContain("A browser is open for you to sign in to Yandex AI Studio.")
      // Nothing is said about a profile or a CLI: the sign-in goes through the browser alone.
      expect(text.includes("Profile:")).toBe(false)
      expect(text.includes("yc ")).toBe(false)
    })

    test("the window says what is waited for and how to cancel it, and has no key of its own", async () => {
      // The window is drawn, as in OpenCode: its key is registered when the window starts.
      await restart({}, { drawDialogs: true })
      const asked = closes()
      browser()

      const text = (await fake.dialogText()).join("\n")
      expect(text).toContain("Yandex AI Studio: sign-in")
      expect(text).toContain("waits up to 5 min")
      // The window is drawn 80 columns wide, so the line is wrapped.
      expect(text).toContain("OpenCode waits up to 5 min; closing")
      expect(text).toContain("window cancels the sign-in")

      // The way to close the window is named once, in the header, as in the other windows.
      expect(text.split("\n")[0]).toMatch(/sign-in\s+esc$/)
      expect(text.match(/\besc\b/g)).toHaveLength(1)
      expect(fake.dialogOpen()).toBe(true)

      // No key of the window's own: `enter` is pressed by habit too easily to cancel a sign-in.
      expect(JSON.stringify(fake.commands)).not.toContain("sign-in")
      expect(asked()).toBe(0)
    })

    // The texts of the window are read once per drawing: the window is drawn again for the next test.
    test("while the account of the token is loaded, the window says so and that closing it cancels the sign-in", async () => {
      await restart({}, { drawDialogs: true })
      browser()
      // The browser did its part; the account of the token is looked for now.
      fake.emit("auth.stage", { stage: "account" })

      const loading = (await fake.dialogText()).join("\n")
      expect(loading).toContain("The sign-in is done.")
      expect(loading).toContain("The account is being loaded")
      expect(loading).toContain("Closing this window cancels the sign-in.")
      expect(loading).toContain("has no models.")
      // The browser is no longer waited for, and the window does not say it is.
      expect(loading.includes("A browser is open")).toBe(false)
      expect(fake.dialogOpen()).toBe(true)
    })

    test("while the request for the account is asked again, the window says why and that closing it cancels the sign-in; Esc is told to the server part", async () => {
      // A sign-in that needs no browser opens the window at this stage alone.
      await restart({}, { drawDialogs: true })
      const asked = closes()
      fake.emit("auth.stage", { stage: "retry", reason: "The subscriptions did not answer: the server answered 500" })

      const text = (await fake.dialogText()).join("\n")
      expect(text).toContain("Yandex AI Studio: sign-in")
      expect(text).toContain("The subscriptions did not answer")
      expect(text).toContain("The request is asked again.")
      expect(text).toContain("Closing this window cancels the sign-in.")
      // The way to close the window is named once, in the header, as in the other windows.
      expect(text.split("\n")[0]).toMatch(/sign-in\s+esc$/)
      expect(asked()).toBe(0)

      // Esc closes the window, and the server part is told: the sign-in is cancelled in every window of OpenCode.
      fake.closeDialog()
      expect(fake.dialogOpen()).toBe(false)
      expect(asked()).toBe(1)
    })

    test("the window with the reason of a failure says what happened and how to go on", async () => {
      await restart({}, { drawDialogs: true })
      browser()
      fake.emit("auth.stage", { stage: "error", reason: "The sign-in server did not answer", timedOut: false })

      const text = (await fake.dialogText()).join("\n")
      expect(text).toContain("Yandex AI Studio: sign-in")
      expect(text).toContain("The sign-in did not happen.")
      expect(text).toContain("The sign-in server did not answer")
      expect(text).toContain("Close this window to go on. To sign in, run /yc-auth.")
      // The way to close the window is named once, in the header, as in the other windows.
      expect(text.split("\n")[0]).toMatch(/sign-in\s+esc$/)
      expect(fake.dialogOpen()).toBe(true)
    })

    test("the window is open from the start when the sign-in is already waited for, and nothing is told again", async () => {
      await restart({ stage: () => ({ stage: "browser", timeoutMs: fiveMinutes }) })

      expect(fake.dialogOpen()).toBe(true)
      expect(fake.toasts).toEqual([])
      expect(fake.notifications).toEqual([])
    })

    test("the window with the reason of a failure is open from the start too", async () => {
      // A window of OpenCode that opened while another one showed the reason of a failure.
      await restart({ stage: () => ({ stage: "error", reason: "The sign-in server did not answer", timedOut: false }) })

      expect(fake.dialogOpen()).toBe(true)
      expect(fake.toasts).toEqual([])
    })

    test("once the part is stopped, the window is closed here, and the server part is not asked to close it elsewhere", () => {
      const asked = closes()
      browser()

      stop()
      expect(fake.dialogOpen()).toBe(false)
      expect(asked()).toBe(0)
    })

    test("another window taking its place closes the window of the sign-in everywhere and stays open", () => {
      const asked = closes()
      browser()

      // For example `/yc-debug` opened from the palette of commands.
      fake.ctx().ui.dialog.show(() => null, undefined)
      expect(asked()).toBe(1)
      expect(fake.dialogOpen()).toBe(true)

      // The answer of the server part about the closed window does not close that window.
      fake.emit("auth.stage", { stage: "closed", cancelled: true })
      fake.emit("auth.failed", { reason: "The sign-in was cancelled", timedOut: false, cancelled: true })
      expect(fake.dialogOpen()).toBe(true)
      expect(asked()).toBe(1)
    })
  })

  describe("the quota", () => {
    test("a quota below the warning threshold is silent, and the indicator shows both windows", async () => {
      quota(QUOTA_WARN_PERCENT - 1)

      expect(fake.toasts).toEqual([])
      expect(fake.notifications).toEqual([])
      expect(await fake.promptFooter()).toBe(`YC[${QUOTA_WARN_PERCENT - 1}%/35%]`)
    })

    test("from the warning threshold on there is no toast: the indicator alone reports the quota", async () => {
      // The quota is updated every five minutes, and a toast on each update would be a stream of them.
      quota(QUOTA_WARN_PERCENT)
      quota(99)

      expect(fake.toasts).toEqual([])
      expect(await fake.promptFooter()).toBe("YC[99%/35%]")
    })

    test("an exhausted limit is an error", async () => {
      quota(100, { limitReached: true })

      expect(fake.toasts).toEqual([
        { title: TITLE, message: limitReachedMessage({ primaryPercent: 100, secondaryPercent: 35 }), variant: "error" },
      ])
      expect(await fake.promptFooter()).toBe("YC[100%/35%]")
    })

    test("an exhausted limit is told once per period of exhaustion", async () => {
      // The quota is updated every five minutes and after every retry of a 429:
      // the same message on each of these updates would be a stream of toasts.
      quota(100, { limitReached: true })
      quota(100, { limitReached: true, secondaryPercent: 36 })
      quota(100, { limitReached: true, secondaryPercent: 37 })
      expect(fake.toasts).toHaveLength(1)

      // The limit is gone: the next exhaustion is a new period, told again.
      quota(100, { limitReached: false, secondaryPercent: 38 })
      quota(100, { limitReached: true, secondaryPercent: 39 })
      expect(fake.toasts).toHaveLength(2)
      expect(fake.toasts[1]?.message).toBe(limitReachedMessage({ primaryPercent: 100, secondaryPercent: 39 }))
      // Meanwhile the indicator follows every update.
      expect(await fake.promptFooter()).toBe("YC[100%/39%]")
    })

    test("the indicator follows every event, whatever the message", async () => {
      quota(10, { secondaryPercent: 20 })
      quota(40, { secondaryPercent: 50 })

      expect(await fake.promptFooter()).toBe("YC[40%/50%]")
    })

    test("the quota read at the start is shown without a message", async () => {
      await restart({ usage: () => ({ planType: "pro", primaryPercent: 85, secondaryPercent: 35 }) })

      expect(await fake.promptFooter()).toBe("YC[85%/35%]")
      expect(fake.toasts).toEqual([])
    })

    test("while there is no quota at the start, the interface part keeps asking for it", async () => {
      let reads = 0
      await restart({
        usage: () => (++reads < 3 ? null : { primaryPercent: 29, secondaryPercent: 35 }),
      })

      expect(await fake.promptFooter()).toBe("")
      await footerBecomes("YC[29%/35%]")
      expect(reads).toBe(3)
    })
  })

  describe("without a sign-in", () => {
    /** The answer of the server part about the state of the sign-in; `change` moves it later. */
    const withStatus = (state: string) => {
      let current = state
      const answers = { status: () => ({ state: current }) }
      return { answers, change: (next: string) => (current = next) }
    }

    test("signed out: the red indicator instead of the quota; one toast with the whole sentence", async () => {
      const { answers } = withStatus("signed-out")
      await restart({ ...answers, usage: () => ({ planType: "pro", primaryPercent: 29, secondaryPercent: 35 }) })

      expect(await indicatorShown()).toBe("YC[SIGN IN]")
      await Bun.sleep(50)
      // The whole sentence, once.
      expect(fake.toasts).toEqual([{ title: TITLE, message: NO_SIGN_IN["signed-out"].toast, variant: "error" }])
      expect(fake.notifications).toEqual([])
    })

    test("the advice takes the room each place has", async () => {
      const { answers, change } = withStatus("signed-out")
      await restart(answers)
      // A session on a model of the plugin: the session where the line above the prompt input is shown.
      session()
      await indicatorShown()

      // The indicator has one place only: the footer of the home screen is not claimed,
      // because that row showed it a second time next to the prompt.
      expect(await fake.slotText("home.footer.status")).toBe("")
      // The row under the prompt input is shared with other things: the indicator alone.
      expect(await fake.slotText("prompt.footer.status")).toBe("YC[SIGN IN]")
      // Above the prompt input inside a session there is a line of its own: the whole sentence, indented like the messages of the session.
      expect(await fake.slotText("session.composer.top")).toBe(
        "   YC[SIGN IN] Yandex AI Studio is not signed in. Run /yc-auth to sign in.",
      )
      // With a sign-in the line is gone.
      change("valid")
      fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })
      await Bun.sleep(30)
      expect(await fake.slotText("session.composer.top")).toBe("")
      expect(await fake.slotText("prompt.footer.status")).toBe("")
    })

    test("on the home screen the sentence is the bottom line of the screen", async () => {
      const { answers, change } = withStatus("signed-out")
      await restart(answers)
      await indicatorShown()

      // The line is placed before the footer of the home screen, which the host draws itself.
      // The places around the row under the prompt input are not used: they lie inside that row.
      expect(fake.placement("home.footer")).toBe("before")
      expect(fake.placement("prompt.footer")).toBeUndefined()
      expect(fake.placement("prompt.footer.status")).toBe("append")
      // Centred on the line: free space on both sides of the sentence, and it keeps to one line.
      const homeLine = await fake.slotText("home.footer")
      expect(homeLine).toMatch(/^ +Yandex AI Studio is not signed in\. Run \/yc-auth to sign in\. *$/)
      // The indicator stays in its own row, once.
      expect(await fake.slotText("prompt.footer.status")).toBe("YC[SIGN IN]")

      // The other state has its own sentence, and a sign-in takes the line away.
      change("failed")
      fake.emit("auth.failed", { reason: "The sign-in server did not answer", timedOut: false, cancelled: false })
      expect(await fake.slotText("home.footer")).toMatch(/^ +Yandex AI Studio could not get a token\. Run \/yc-auth to try again\. *$/)
      change("valid")
      fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })
      await Bun.sleep(30)
      expect(await fake.slotText("home.footer")).toBe("")
    })

    test("a failed attempt: another indicator and another toast", async () => {
      const { answers } = withStatus("failed")
      await restart(answers)

      expect(await indicatorShown()).toBe("YC[ERROR]")
      await Bun.sleep(50)
      expect(fake.toasts).toEqual([{ title: TITLE, message: NO_SIGN_IN.failed.toast, variant: "error" }])
    })

    test("the toast of the failed attempt is the one for entering the state: no second toast", async () => {
      const { answers } = withStatus("signed-out")
      await restart(answers)
      expect(await indicatorShown()).toContain("YC[SIGN IN]")
      await Bun.sleep(50)
      const before = fake.toasts.length

      fake.emit("auth.failed", { reason: "The browser sign-in was not completed", timedOut: true, cancelled: false })
      await Bun.sleep(50)
      expect(fake.toasts.slice(before)).toEqual([
        { title: TITLE, message: "The browser sign-in was not completed", variant: "error" },
      ])
    })

    test("the quota gives way to the indicator and comes back with a sign-in", async () => {
      const { answers, change } = withStatus("failed")
      await restart({ ...answers, usage: () => ({ planType: "pro", primaryPercent: 29, secondaryPercent: 35 }) })
      expect(await indicatorShown()).toContain("YC[ERROR]")

      change("valid")
      fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })
      await footerBecomes("YC[29%/35%]")
    })

    test("the report of a command is followed by a fresh state: after the sign-out the quota gives way to the indicator, without a second toast", async () => {
      const { answers, change } = withStatus("valid")
      await restart({ ...answers, usage: () => ({ planType: "pro", primaryPercent: 29, secondaryPercent: 35 }) })
      await footerBecomes("YC[29%/35%]")

      change("signed-out")
      fake.emit("usage.report", { text: "Signed out of Yandex AI Studio: its tokens are revoked.", variant: "success" })
      expect(await indicatorShown()).toBe("YC[SIGN IN]")
      // The report is the only message: the state has no toast of its own behind it.
      expect(fake.toasts).toEqual([
        { title: TITLE, message: "Signed out of Yandex AI Studio: its tokens are revoked.", variant: "success", duration: 10_000 },
      ])
    })
  })

  describe("a newer version of the plugin", () => {
    /** The plugin as a package, with what OpenCode told about a newer version. */
    const PACKAGE = "opencode-yandex-ai-studio"
    const installed = { version: "1.4.5", target: PACKAGE }
    const available = { state: "available" as const, ...installed }
    const current = { state: "current" as const, ...installed }
    /** The answer of the server part with a sign-in, and what it knows about a newer version; `change` moves it later. */
    const withUpdate = (update: unknown) => {
      let known = update
      const answers = { status: () => ({ state: "valid", plugin: known }) }
      return { answers, change: (next: unknown) => (known = next) }
    }
    /** The list of the plugins as `plugin.check` answers it: the plugin with fresh marks of OpenCode. */
    const listed = (marks: Record<string, unknown>) => ({ data: [{ id: "yandex-ai-studio", source: { type: "package", target: PACKAGE, version: "1.4.5", ...marks } }] })
    /** Waits until the bottom line of the home screen shows text, and returns it. */
    const homeLineShown = async () => {
      for (let i = 0; i < 100 && (await fake.slotText("home.footer")) === ""; i++) await Bun.sleep(10)
      return fake.slotText("home.footer")
    }

    test("the hint is the bottom line of the home screen as long as the newer version is not installed, and no toast announces it", async () => {
      await restart(withUpdate(available).answers)

      // The same line the advice to sign in takes, centred; the indicator under the prompt input is not taken.
      expect(await homeLineShown()).toMatch(/^ +Yandex AI Studio plugin 1\.4\.5 has an update\. Run \/yc-update *$/)
      expect(await fake.promptFooter()).toBe("")
      // The hint is the message: nothing is shown on top of it.
      await Bun.sleep(50)
      expect(fake.toasts).toEqual([])
      expect(fake.notifications).toEqual([])
    })

    test("nothing is hinted in the other states: current, being installed, a local copy, the check switched off, unknown", async () => {
      for (const update of [
        current,
        { state: "updating", ...installed },
        { state: "local", path: "/repo" },
        { state: "disabled" },
        { state: "unknown" },
      ]) {
        await restart(withUpdate(update).answers)
        await Bun.sleep(30)
        expect(await fake.slotText("home.footer")).toBe("")
      }
    })

    test("the sign-in comes first: without it the advice takes the line, and the hint takes it back after the sign-in", async () => {
      let state = "signed-out"
      await restart({ status: () => ({ state, plugin: available }) })
      expect(await homeLineShown()).toMatch(/^ +Yandex AI Studio is not signed in\. Run \/yc-auth to sign in\. *$/)

      // Signed in: the line is the hint now. The toasts are those of the sign-in — its state and its event; the hint has none of its own.
      state = "valid"
      fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })
      expect(await homeLineShown()).toMatch(/^ +Yandex AI Studio plugin 1\.4\.5 has an update\. Run \/yc-update/)
      expect(fake.toasts.every((toast) => !toast.message.includes("update"))).toBe(true)
    })

    test("the line follows what the server part knows: `update.changed` asks the state anew", async () => {
      const { answers, change } = withUpdate(current)
      await restart(answers)
      await Bun.sleep(30)
      expect(await fake.slotText("home.footer")).toBe("")

      // OpenCode finished its check and found a newer version: the server part tells, the line appears.
      change(available)
      fake.emit("update.changed", {})
      expect(await homeLineShown()).toMatch(/has an update\. Run \/yc-update/)

      // The newer version is installed: the line is gone, and nothing was shown on top of it.
      change(current)
      fake.emit("update.changed", {})
      for (let i = 0; i < 100 && (await fake.slotText("home.footer")) !== ""; i++) await Bun.sleep(10)
      expect(await fake.slotText("home.footer")).toBe("")
      expect(fake.toasts).toEqual([])
    })

    test("the line is an indicator of the plugin: it is not shown on a screen of another kind", async () => {
      await restart(withUpdate(available).answers)
      const line = await fake.mountSlot("home.footer")
      try {
        expect(await line.text()).toMatch(/has an update\. Run \/yc-update/)
        // A session on a model of another provider: the decision of the interface part hides everything.
        session(OTHER_MODEL)
        expect(await line.text()).toBe("")
        // A session on a model of the plugin is shown the indicators again (on the home screen the line stands whatever the model).
        session()
        expect(await line.text()).toMatch(/has an update\. Run \/yc-update/)
      } finally {
        await line.dispose()
      }
    })

    test("a click on the sentence of the hint runs /yc-update; a click in the empty part of the line does not", async () => {
      await restart(withUpdate(available).answers)
      const line = await fake.mountSlot("home.footer")
      try {
        const sentence = "Yandex AI Studio plugin 1.4.5 has an update. Run /yc-update"
        const shown = await line.text()
        // The sentence is centred in the line, which is as wide as the terminal: the line alone would be a large
        // target for a stray click at the bottom of the home screen.
        const from = shown.indexOf(sentence)
        expect(from).toBeGreaterThan(0)
        // The line is as wide as the terminal of the test renderer.
        expect(from + sentence.length).toBeLessThan(80)

        // A click in the empty part of the line, on either side of the sentence, asks for nothing.
        await line.click(0, 0)
        await line.click(from - 1, 0)
        await line.click(from + sentence.length, 0)
        await Bun.sleep(30)
        expect(fake.pluginCalls).toEqual([])

        // A click on the sentence: anywhere on it.
        await line.click(from, 0)
        await Bun.sleep(30)
        expect(fake.pluginCalls.map((call) => call.method)).toEqual(["check"])
        await line.click(from + sentence.length - 1, 0)
        await Bun.sleep(30)
        expect(fake.pluginCalls.map((call) => call.method)).toEqual(["check", "check"])
      } finally {
        await line.dispose()
      }
    })

    describe("the command /yc-update", () => {
      /** Waits until the command is done asking OpenCode: the given number of calls, or a toast. */
      const callsBecome = async (count: number) => {
        for (let i = 0; i < 100 && fake.pluginCalls.length < count; i++) await Bun.sleep(10)
        await Bun.sleep(30)
        return fake.pluginCalls
      }

      test("asks OpenCode to ask npm right now, and installs the newer version it finds; nothing is told of the success", async () => {
        let statusCalls = 0
        await restart({ ...withUpdate(available).answers, status: () => (statusCalls++, { state: "valid", plugin: available }) })
        fake.pluginAnswers.check = () => listed({ outdated: true })

        await fake.runCommand("yandex-ai-studio.update")
        const calls = await callsBecome(2)

        // The check asks for the package by name, with the location of the window; the update does the same.
        expect(calls).toEqual([
          { method: "check", input: { location: { directory: "/project" }, target: PACKAGE } },
          { method: "update", input: { location: { directory: "/project" }, targets: [PACKAGE] } },
        ])
        // The toasts are those of the command: what it is doing. The success is not told from here — the plugin is
        // loaded anew from the new version, and the hint goes away with it.
        expect(fake.toasts).toEqual([{ title: TITLE, message: "Updating the Yandex AI Studio plugin 1.4.5…", variant: "info", duration: 10_000 }])
        // The state is asked for anew all the same: the update may end without the reload.
        expect(statusCalls).toBeGreaterThan(1)
      })

      test("when npm has nothing newer, says so and installs nothing", async () => {
        await restart(withUpdate(available).answers)
        // The mark of OpenCode was a day old: npm answers that 1.4.5 is the latest.
        fake.pluginAnswers.check = () => listed({})

        await fake.runCommand("yandex-ai-studio.update")
        expect((await callsBecome(1)).map((call) => call.method)).toEqual(["check"])
        expect(fake.toasts).toEqual([{ title: TITLE, message: "Yandex AI Studio plugin 1.4.5 is the latest version.", variant: "info", duration: 10_000 }])
      })

      test("a check that finds the plugin already being installed says so, and installs nothing more", async () => {
        await restart(withUpdate(available).answers)
        fake.pluginAnswers.check = () => listed({ outdated: true, updating: true })

        await fake.runCommand("yandex-ai-studio.update")
        expect((await callsBecome(1)).map((call) => call.method)).toEqual(["check"])
        expect(fake.toasts).toEqual([
          { title: TITLE, message: "OpenCode is already installing a newer version of the Yandex AI Studio plugin.", variant: "info", duration: 10_000 },
        ])
      })

      test("while OpenCode is already installing, says so and asks nothing", async () => {
        await restart(withUpdate({ state: "updating", ...installed }).answers)

        await fake.runCommand("yandex-ai-studio.update")
        await Bun.sleep(30)
        expect(fake.pluginCalls).toEqual([])
        expect(fake.toasts).toEqual([
          { title: TITLE, message: "OpenCode is already installing a newer version of the Yandex AI Studio plugin.", variant: "info", duration: 10_000 },
        ])
      })

      test("a local copy, a switched-off check, and a plugin OpenCode does not list say why nothing can be done", async () => {
        const said: [string, string][] = []
        for (const [update, message, variant] of [
          [{ state: "local", path: "/repo" }, "This copy of the Yandex AI Studio plugin runs from a directory: /yc-update updates a plugin installed from npm.", "info"],
          [{ state: "disabled" }, "The check for updates is switched off: the option updateCheck of the plugin is false.", "warning"],
          [{ state: "unknown" }, "OpenCode does not list the Yandex AI Studio plugin as a package: there is nothing to update.", "warning"],
        ] as const) {
          await restart(withUpdate(update).answers)
          await fake.runCommand("yandex-ai-studio.update")
          await Bun.sleep(20)
          said.push([fake.toasts.at(-1)?.message ?? "", fake.toasts.at(-1)?.variant ?? ""])
          expect(fake.toasts).toHaveLength(1)
          // Nothing was asked of OpenCode: there is nothing to ask.
          expect(fake.pluginCalls).toEqual([])
        }
        expect(said).toEqual([
          ["This copy of the Yandex AI Studio plugin runs from a directory: /yc-update updates a plugin installed from npm.", "info"],
          ["The check for updates is switched off: the option updateCheck of the plugin is false.", "warning"],
          ["OpenCode does not list the Yandex AI Studio plugin as a package: there is nothing to update.", "warning"],
        ])
        // Nothing was asked of OpenCode: there is nothing to ask.
        expect(fake.pluginCalls).toEqual([])
      })

      test("right after the start the state may be unknown although OpenCode lists the plugin: the command asks for the state anew first", async () => {
        const { answers, change } = withUpdate({ state: "unknown" })
        await restart(answers)
        // The list of OpenCode came since the first answer of the server part: the next answer knows the newer version.
        change(available)
        fake.pluginAnswers.check = () => listed({ outdated: true })

        await fake.runCommand("yandex-ai-studio.update")
        expect((await callsBecome(2)).map((call) => call.method)).toEqual(["check", "update"])
        expect(fake.toasts.map((toast) => toast.variant)).toEqual(["info"])
      })

      test("a refusal of OpenCode is said as an error, and nothing is installed after a refused check", async () => {
        await restart(withUpdate(available).answers)
        fake.pluginAnswers.check = () => {
          throw { type: "rpc.internal", message: "npm could not be reached" }
        }

        await fake.runCommand("yandex-ai-studio.update")
        expect((await callsBecome(1)).map((call) => call.method)).toEqual(["check"])
        expect(fake.toasts).toEqual([
          { title: TITLE, message: "OpenCode could not check for a newer version of the Yandex AI Studio plugin: npm could not be reached", variant: "error", duration: 10_000 },
        ])
      })

      test("a refused update is said as an error, after the toast that said the plugin was being updated", async () => {
        await restart(withUpdate(available).answers)
        fake.pluginAnswers.check = () => listed({ outdated: true })
        fake.pluginAnswers.update = () => {
          throw { type: "rpc.internal", message: "the registry refused" }
        }

        await fake.runCommand("yandex-ai-studio.update")
        expect((await callsBecome(2)).map((call) => call.method)).toEqual(["check", "update"])
        expect(fake.toasts.map((toast) => [toast.message, toast.variant])).toEqual([
          ["Updating the Yandex AI Studio plugin 1.4.5…", "info"],
          ["The update of the Yandex AI Studio plugin did not go through: the registry refused", "error"],
        ])
      })

      test("chosen in the palette or given in the prompt: the same command, and no session is opened", async () => {
        await restart(withUpdate(available).answers)
        expect(fake.commands.find((command) => command.id === "yandex-ai-studio.update")).toMatchObject({
          title: "Yandex AI Studio: update",
          description: "Update the Yandex AI Studio plugin",
          slash: { name: "yc-update", arguments: true },
        })
        await fake.runCommand("yandex-ai-studio.update")
        await callsBecome(1)
        expect(fake.dialogOpen()).toBe(false)
      })
    })
  })

  describe("where the indicators are shown", () => {
    /** The answer of the server part: the user is signed out. */
    const signedOut = { status: () => ({ state: "signed-out" }) }
    /** Waits until the state without a sign-in has arrived: it is told by its toast, wherever the screen is. */
    const stateArrived = async () => {
      for (let i = 0; i < 100 && !fake.toasts.some((toast) => toast.variant === "error"); i++) await Bun.sleep(10)
      expect(fake.toasts).toHaveLength(1)
    }

    test("on the home screen the indicators are shown whatever model is selected for a new session", async () => {
      await restart({ ...signedOut, usage: () => ({ planType: "pro", primaryPercent: 29, secondaryPercent: 35 }) })
      // The new session is on a model of another provider.
      fake.screen.select(OTHER_MODEL)
      fake.screen.models([OTHER_MODEL])

      expect(await indicatorShown()).toBe("YC[SIGN IN]")
      expect(await fake.slotText("home.footer")).toMatch(/^ +Yandex AI Studio is not signed in\. Run \/yc-auth to sign in\. *$/)
    })

    test("in a session on a model of the plugin the indicator is under the prompt input, and the advice is the line above it", async () => {
      await restart(signedOut)
      session()

      expect(await indicatorShown()).toBe("YC[SIGN IN]")
      expect(await fake.slotText("session.composer.top")).toBe(
        "   YC[SIGN IN] Yandex AI Studio is not signed in. Run /yc-auth to sign in.",
      )
    })

    test("in a session on a model of another provider the indicator and the advice are not shown", async () => {
      await restart(signedOut)
      session(OTHER_MODEL)
      await stateArrived()

      expect(await fake.promptFooter()).toBe("")
      expect(await fake.slotText("session.composer.top")).toBe("")
    })

    test("the quota is an indicator too: in a session on a model of another provider it is not shown", async () => {
      await restart({ status: () => ({ state: "valid" }), usage: () => ({ planType: "pro", primaryPercent: 29, secondaryPercent: 35 }) })
      // The quota arrives on the home screen.
      await footerBecomes("YC[29%/35%]")

      // A session on a model of another provider does not show it...
      session(OTHER_MODEL)
      expect(await fake.promptFooter()).toBe("")
      // ... and a session on a model of the plugin does.
      session()
      expect(await fake.promptFooter()).toBe("YC[29%/35%]")
    })

    test("a message is not an indicator: the exhausted limit is still reported in a session on a model of another provider", async () => {
      session(OTHER_MODEL)
      quota(100, { limitReached: true })

      expect(fake.toasts).toEqual([{ title: TITLE, message: limitReachedMessage({ primaryPercent: 100, secondaryPercent: 35 }), variant: "error" }])
      expect(await fake.promptFooter()).toBe("")
    })

    test("a slot that stays on the screen follows the selected model without being drawn anew, as the host keeps it", async () => {
      quota(29, { secondaryPercent: 35 })
      // A session on a model of another provider.
      session(OTHER_MODEL)
      const footer = await fake.mountSlot("prompt.footer.status")
      try {
        expect(await footer.text()).toBe("")
        // A model of the plugin is selected in the prompt: the quota appears in the same drawing.
        fake.screen.select(OUR_MODEL)
        expect(await footer.text()).toBe("YC[29%/35%]")
        // And with another model it is gone again.
        fake.screen.select(OTHER_MODEL)
        expect(await footer.text()).toBe("")
        // The home screen shows it whatever is selected.
        fake.screen.route({ type: "home" })
        expect(await footer.text()).toBe("YC[29%/35%]")
      } finally {
        await footer.dispose()
      }
    })

    test("a click on the quota indicator opens the window of /yc-usage", async () => {
      // The window is drawn by the test renderer here, to read its body.
      await restart(
        {
          refreshUsage: () => ({ usage: { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false }, error: null }),
        },
        { drawDialogs: true },
      )
      quota(29, { secondaryPercent: 35 })
      const footer = await fake.mountSlot("prompt.footer.status")
      try {
        expect(await footer.text()).toBe("YC[29%/35%]")
        expect(fake.dialogOpen()).toBe(false)
        // The click lands on the indicator: the first row of the slot, its first column.
        await footer.click(0, 0)
        expect(fake.dialogOpen()).toBe(true)
        // The window is the one of `/yc-usage`: the quota in its body.
        expect((await fake.dialogText()).join("\n")).toContain("5h window")
      } finally {
        await footer.dispose()
      }
    })

    test("a click on the indicator without a sign-in starts the sign-in, as /yc-auth does; the open browser asks nothing", async () => {
      const asked: string[] = []
      await restart({
        status: () => ({ state: "signed-out" }),
        signIn: () => {
          asked.push("signIn")
          return { text: "Signed in to Yandex AI Studio", variant: "success" }
        },
      })
      await stateArrived()
      let footer = await fake.mountSlot("prompt.footer.status")
      try {
        expect(await footer.text()).toBe("YC[SIGN IN]")
        await footer.click(0, 0)
        expect(asked).toEqual(["signIn"])
      } finally {
        await footer.dispose()
      }

      // The browser of the sign-in is open: the indicator says so, and a click asks for nothing — the attempt is on.
      fake.emit("auth.stage", { stage: "browser", timeoutMs: fiveMinutes })
      footer = await fake.mountSlot("prompt.footer.status")
      try {
        expect(await footer.text()).toBe("YC[AUTH…]")
        await footer.click(0, 0)
        expect(asked).toEqual(["signIn"])
      } finally {
        await footer.dispose()
      }
    })

    test("a click on the error indicator starts the sign-in too", async () => {
      const asked: string[] = []
      await restart({
        status: () => ({ state: "failed", error: "The browser could not be opened" }),
        signIn: () => {
          asked.push("signIn")
          return { text: "Signed in to Yandex AI Studio", variant: "success" }
        },
      })
      const footer = await fake.mountSlot("prompt.footer.status")
      try {
        expect(await footer.text()).toBe("YC[ERROR]")
        await footer.click(0, 0)
        expect(asked).toEqual(["signIn"])
      } finally {
        await footer.dispose()
      }
    })

    test("the line of advice stays on the screen and follows the screen the same way", async () => {
      await restart(signedOut)
      session()
      await stateArrived()
      const line = await fake.mountSlot("session.composer.top")
      try {
        expect(await line.text()).toBe("   YC[SIGN IN] Yandex AI Studio is not signed in. Run /yc-auth to sign in.")
        fake.screen.select(OTHER_MODEL)
        expect(await line.text()).toBe("")
        fake.screen.select(OUR_MODEL)
        expect(await line.text()).toContain("Run /yc-auth to sign in.")
      } finally {
        await line.dispose()
      }
    })

    test("when OpenCode has no models, the indicators are shown in a session too: a sign-in to the plugin is the way to get any", async () => {
      await restart(signedOut)
      fake.screen.route(SESSION)
      fake.screen.models([])
      fake.screen.select(undefined)

      expect(await indicatorShown()).toBe("YC[SIGN IN]")
      expect(await fake.slotText("session.composer.top")).toContain("Run /yc-auth to sign in.")
    })

    test("until OpenCode has told its models, a session with no model of the plugin selected shows nothing", async () => {
      await restart(signedOut)
      fake.screen.route(SESSION)
      fake.screen.models(undefined)
      await stateArrived()

      expect(await fake.promptFooter()).toBe("")
      expect(await fake.slotText("session.composer.top")).toBe("")
    })

    test("on the page of a plugin nothing is shown, even with a model of the plugin selected", async () => {
      await restart(signedOut)
      session()
      fake.screen.route({ type: "plugin", id: "story", name: "Storybook" })
      await stateArrived()

      expect(await fake.promptFooter()).toBe("")
      expect(await fake.slotText("session.composer.top")).toBe("")
    })

    test("the models of the plugin are told by the providerID of the answer of status, for the options do not reach this part", async () => {
      // The options would say another id, if they reached this part at all: the answer of the server part decides.
      fake.screen.options.providerID = "their-studio"
      await restart({
        status: () => ({ state: "valid", providerID: "my-studio" }),
        usage: () => ({ planType: "pro", primaryPercent: 29, secondaryPercent: 35 }),
      })
      session({ providerID: "my-studio", modelID: OUR_MODEL.modelID })
      expect(await fake.promptFooter()).toBe("YC[29%/35%]")

      // The same model under the default id belongs to another provider now.
      fake.screen.select(OUR_MODEL)
      expect(await fake.promptFooter()).toBe("")
    })
  })

  test("the result of /yc-auth is shown as a message that stays for ten seconds", () => {
    fake.emit("usage.report", { text: "Signed in to Yandex AI Studio (the token is valid until 14:30:00)", variant: "success" })

    expect(fake.toasts).toEqual([
      { title: TITLE, message: "Signed in to Yandex AI Studio (the token is valid until 14:30:00)", variant: "success", duration: 10_000 },
    ])
  })

  describe("the server part of the directory is not there yet", () => {
    /**
     * The refusal as the client gives it while the server part of the
     * directory is not loaded (seen live in the interface on 2.5.1): a plain
     * object, not an `Error`. OpenCode unloads the server part of a directory
     * that saw no session activity for an hour and answers the first call
     * made after that this way; the next call is answered. A call of the
     * interface part waits for it (`src/tui/rpc.ts`); the windows of
     * `/yc-usage` and `/yc-debug` wait the same way and are checked in the
     * real interface (`test/integration/tui`): their frame is not drawn here.
     */
    const unavailable = () => ({ type: "rpc.unavailable", message: "RPC is unavailable: yandex-ai-studio" })
    const reading = { planType: "pro", primaryPercent: 29, secondaryPercent: 35, limitReached: false }

    test("the quota in the footer is asked for again until the server part is there", async () => {
      let calls = 0
      await restart({
        // Refused twice while the server part loads: the client throws.
        usage: () => {
          if (++calls < 3) throw unavailable()
          return reading
        },
      })
      await footerBecomes("YC[29%/35%]")
      expect(calls).toBe(3)
    })

    test("the state of the sign-in is asked for again as well", async () => {
      let calls = 0
      await restart({
        // Refused once; here the client answers with a rejected promise.
        status: async () => {
          if (++calls < 2) throw unavailable()
          return { state: "signed-out" }
        },
      })
      await footerBecomes("YC[SIGN IN]")
      expect(calls).toBe(2)
    })
  })

  describe("the commands", () => {
    test("every command is in the command palette; the ones that open a window or update the plugin are commands of the prompt too", () => {
      /** What the plugin registered: the id, the title, the slash command of the prompt and whether the prompt runs it itself. */
      const registered = () => fake.commands.map((command) => [command.id, command.title, command.slash?.name, command.slash?.arguments])
      // The id is what a keybind names: the name of the command without `yc-`.
      // `/yc-auth` and `/yc-signout` are commands of the server, which owns their names in the prompt; the palette asks the server part for them.
      expect(registered()).toEqual([
        ["yandex-ai-studio.auth", "Yandex AI Studio: sign in", undefined, undefined],
        ["yandex-ai-studio.signout", "Yandex AI Studio: sign out", undefined, undefined],
        ["yandex-ai-studio.debug", "Yandex AI Studio: debug", "yc-debug", true],
        ["yandex-ai-studio.usage", "Yandex AI Studio: usage", "yc-usage", true],
        ["yandex-ai-studio.analytics", "Yandex AI Studio: analytics", "yc-analytics", true],
        ["yandex-ai-studio.switch-folder", "Yandex AI Studio: switch folder", "yc-switch-folder", true],
        ["yandex-ai-studio.update", "Yandex AI Studio: update", "yc-update", true],
      ])
      for (const command of fake.commands) expect([command.palette, command.group], command.id).toEqual([true, TITLE])
      // The sign-in says what it does.
      expect(fake.commands[0]?.description).toBe("Sign in to Yandex AI Studio again (the browser)")
    })

    test("/yc-auth and /yc-signout chosen in the palette are asked of the server part, and the answer is shown as a toast", async () => {
      const asked: string[] = []
      let statusCalls = 0
      await restart({
        signIn: () => {
          asked.push("signIn")
          return { text: "Signed in to Yandex AI Studio, the token is valid until 14:30:00", variant: "success" }
        },
        signOut: () => {
          asked.push("signOut")
          return {
            text: "Signed out of Yandex AI Studio, but its tokens could not all be revoked: they end by themselves. To sign in again run /yc-auth.",
            variant: "warning",
          }
        },
        status: () => {
          statusCalls++
          return { state: "valid" }
        },
      })
      const statusesBefore = statusCalls

      await fake.runCommand("yandex-ai-studio.auth")
      await fake.runCommand("yandex-ai-studio.signout")
      expect(asked).toEqual(["signIn", "signOut"])
      // The report of the action is shown the way the report of the command is.
      expect(fake.toasts).toEqual([
        { title: TITLE, message: "Signed in to Yandex AI Studio, the token is valid until 14:30:00", variant: "success", duration: 10_000 },
        {
          title: TITLE,
          message: "Signed out of Yandex AI Studio, but its tokens could not all be revoked: they end by themselves. To sign in again run /yc-auth.",
          variant: "warning",
          duration: 10_000,
        },
      ])
      // The action may have changed the state of the sign-in: it is asked for again, once per action.
      expect(statusCalls).toBe(statusesBefore + 2)
      // The palette is used on the home screen too: the action opens nothing here.
      expect(fake.dialogOpen()).toBe(false)
    })

    test("an action the server part did not answer is said so", async () => {
      // A method that failed is a final answer (`rpc.internal`): it is not asked for again.
      await restart({ signIn: () => { throw { type: "rpc.internal", message: "the token manager is busy" } } })

      await fake.runCommand("yandex-ai-studio.auth")
      expect(fake.toasts).toEqual([{ title: TITLE, message: "The command did not reach the plugin: the token manager is busy", variant: "error", duration: 10_000 }])
    })

    test("the sign-in asked for in the palette is said once: its event has told the outcome to every window, and the report is not shown over it", async () => {
      const report = { text: "Signed in to Yandex AI Studio, the token is valid until 14:30:00", variant: "success" }
      // OpenCode 2.5.1 delivers the event of the attempt before the answer.
      await restart({
        signIn: () => {
          fake.emit("auth.succeeded", { expiresAt: EXPIRES_AT })
          return report
        },
      })
      await fake.runCommand("yandex-ai-studio.auth")
      expect(fake.toasts).toEqual([{ title: TITLE, message: authSucceededMessage(EXPIRES_AT), variant: "success", duration: 3_000 }])

      // OpenCode 2.6.7 delivers the answer first: the report is shown, and the toast of the event replaces it.
      await restart({ signIn: () => report })
      await fake.runCommand("yandex-ai-studio.auth")
      expect(fake.toasts).toEqual([{ title: TITLE, message: report.text, variant: "success", duration: 10_000 }])

      // A refusal without an attempt has no event: the report is what is shown.
      const refusal = { text: "Yandex AI Studio: the browser sign-ins of every window of OpenCode ended without a sign-in", variant: "error" }
      await restart({ signIn: () => refusal })
      await fake.runCommand("yandex-ai-studio.auth")
      expect(fake.toasts).toEqual([{ title: TITLE, message: refusal.text, variant: "error", duration: 10_000 }])

      // The user stopped the sign-in: the event says nothing, and the report does.
      const stopped = { text: "The sign-in was cancelled. To sign in run /yc-auth.", variant: "warning" }
      await restart({
        signIn: () => {
          fake.emit("auth.failed", { reason: "The sign-in was cancelled", timedOut: false, cancelled: true })
          return stopped
        },
      })
      await fake.runCommand("yandex-ai-studio.auth")
      expect(fake.toasts).toEqual([{ title: TITLE, message: stopped.text, variant: "warning", duration: 10_000 }])
    })

    test("/yc-debug, /yc-usage and /yc-analytics open a window each", async () => {
      await fake.runCommand("yandex-ai-studio.usage")
      expect(fake.dialogOpen()).toBe(true)
      expect(fake.dialogSize()).toBe("large")
      // The small window stays a quarter of the way down the screen, where it
      // does not cover the prompt input and the status line of the home screen.
      expect(fake.dialogCentered()).toBeUndefined()
      fake.closeDialog()
      expect(fake.dialogOpen()).toBe(false)

      // The window of `/yc-analytics` is as wide as `/yc-debug` (the names of the types of the events and the paths
      // of the directories are long), and stands in the middle of the screen like it: a short body a quarter of the
      // way down read as a window put at random.
      await fake.runCommand("yandex-ai-studio.analytics")
      expect(fake.dialogOpen()).toBe(true)
      expect(fake.dialogSize()).toBe("xlarge")
      expect(fake.dialogCentered()).toBe(true)
      fake.closeDialog()

      // The window of `/yc-debug` grows with its body: it is in the middle of the screen,
      // and its body keeps to the screen at any size of the terminal (see `Window`).
      await fake.runCommand("yandex-ai-studio.debug")
      expect(fake.dialogSize()).toBe("xlarge")
      expect(fake.dialogCentered()).toBe(true)
      fake.closeDialog()
    })

    describe("the window of /yc-usage", () => {
      /** What the server part answers when the page could not be opened; when the browser is opening, it answers nothing. */
      const REPORT = { text: "The subscriptions page could not be opened: no browser", variant: "error" }
      /** The answers of the server part for the window, and the methods it was asked for, in order. */
      const server = (open: () => unknown = () => null) => {
        const asked: string[] = []
        return {
          asked,
          answers: {
            refreshUsage: () => ({ usage: { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false }, error: null }),
            openSubscriptions: () => {
              asked.push("openSubscriptions")
              return open()
            },
          },
        }
      }
      /** Opens the window with the usage of the answers; the terminal is tall enough for the whole body. */
      const openWindow = async (answers: Record<string, (input: never) => unknown>) => {
        await restart(answers, { drawDialogs: true, rows: 24 })
        await fake.runCommand("yandex-ai-studio.usage")
      }
      /** The text of the open window once the usage has arrived in it. */
      const loadedText = async () => {
        let text = ""
        for (let i = 0; i < 100 && !text.includes("Plan"); i++) {
          await Bun.sleep(10)
          text = (await fake.dialogText()).join("\n")
        }
        return text
      }
      /** Waits for the toast of the report and returns the toasts shown. */
      const toastShown = async () => {
        for (let i = 0; i < 100 && fake.toasts.length === 0; i++) await Bun.sleep(10)
        return fake.toasts
      }
      /** Waits until the server part was asked for the page `count` times, and a moment more: a toast of the answer would be shown by then. */
      const opened = async (asked: string[], count: number) => {
        for (let i = 0; i < 100 && asked.length < count; i++) await Bun.sleep(10)
        expect(asked).toHaveLength(count)
        await Bun.sleep(50)
      }

      // A key or a click of the window works while its drawing lives: the text of the window is read after
      // the actions, for a reading disposes the drawing (see `dialogText`).
      test("the key m and a click on the row of the subscriptions ask the server part to open the page, and nothing is shown: the browser is the report itself; the row and the footer name the key", async () => {
        const { asked, answers } = server()
        await openWindow(answers)
        // Nothing is asked for until the user asks.
        expect(asked).toEqual([])
        expect(fake.toasts).toEqual([])

        expect(await fake.press("m")).toBe(true)
        await opened(asked, 1)
        // A click on the row of the subscriptions does the same.
        await fake.dialogClick("manage in the browser")
        await opened(asked, 2)
        // No toast: the browser that opens is the report itself.
        expect(fake.toasts).toEqual([])

        const text = await loadedText()
        expect(text).toMatch(/Subscriptions\s+manage in the browser \(m\)/)
        expect(text).toContain("manage subscriptions m")
        // The window stays open.
        expect(fake.dialogOpen()).toBe(true)
      })

      test("when the page could not be opened, the report of the server part is the toast", async () => {
        const { asked, answers } = server(() => REPORT)
        await openWindow(answers)
        expect(await fake.press("m")).toBe(true)
        expect(await toastShown()).toEqual([{ title: TITLE, message: REPORT.text, variant: "error", duration: 10_000 }])
        expect(asked).toEqual(["openSubscriptions"])
      })

      test("a click on another row asks for nothing", async () => {
        const { asked, answers } = server()
        await openWindow(answers)
        await fake.dialogClick("enterprise")
        await Bun.sleep(20)
        expect(asked).toEqual([])
      })

      test("the keys work in the Russian layout too: the letter of the layout is bound next to the key", async () => {
        const { asked, answers } = server()
        await openWindow(answers)
        // `m` is `ь` in the Russian layout; the keymap has a command for each.
        expect(fake.commands.map((command) => command.bind)).toEqual(expect.arrayContaining(["m", "ь", "c", "с"]))
        expect(await fake.press("ь")).toBe(true)
        await opened(asked, 1)
        expect(fake.toasts).toEqual([])
        // The copy key has its twin as well; it is not pressed here: the copy goes to the clipboard of the machine
        // the test runs on, and the real-interface test checks the copy.
      })

      test("when the server part refuses, the toast says so", async () => {
        const { answers } = server(() => {
          throw { type: "rpc.internal", message: "the browser could not be opened" }
        })
        await openWindow(answers)
        expect(await fake.press("m")).toBe(true)
        expect(await toastShown()).toEqual([
          { title: TITLE, message: "The request did not reach the plugin: the browser could not be opened", variant: "error", duration: 10_000 },
        ])
      })
    })

    describe("the window of /yc-analytics", () => {
      /** The report of the server part: the events are sent, and this directory sent some. */
      const REPORT: AnalyticsReport = {
        enabled: true,
        current: {
          pid: 4242,
          directory: "/project",
          at: Date.now(),
          events: 4,
          pending: 0,
          sent: 4,
          failed: 0,
          rejected: 0,
          dropped: 0,
          byType: [{ type: "opencode.turn_event", events: 1, sent: 1 }],
        },
        others: [],
      }
      /** The answers of the server part for the window, how many times the report was asked for, and what was asked each time. */
      const server = (report: () => unknown = () => REPORT) => {
        const asked: string[] = []
        const inputs: unknown[] = []
        return { asked, inputs, answers: { analytics: (input: unknown) => {
          asked.push("analytics")
          inputs.push(input)
          return report()
        } } }
      }
      /** Opens the window with the analytics of the answers; the terminal is tall enough for the whole body. */
      const openWindow = async (answers: Record<string, (input: never) => unknown>) => {
        await restart(answers, { drawDialogs: true, rows: 30 })
        await fake.runCommand("yandex-ai-studio.analytics")
      }
      /** The text of the open window once the report has arrived in it. */
      const loadedText = async (marker = "Events") => {
        let text = ""
        for (let i = 0; i < 100 && !text.includes(marker); i++) {
          await Bun.sleep(10)
          text = (await fake.dialogText()).join("\n")
        }
        return text
      }
      const askedTimes = async (asked: string[], times: number) => {
        for (let i = 0; i < 100 && asked.length < times; i++) await Bun.sleep(10)
        return asked
      }

      test("asks the report for the directory of the window, shows whether the events are sent and what became of those of that directory; the footer names the key that asks anew", async () => {
        const { asked, inputs, answers } = server()
        await openWindow(answers)
        expect(await askedTimes(asked, 1)).toEqual(["analytics"])
        // The directory of the window goes with every ask: OpenCode gives the method to the copy of the directory its
        // server was started in, which may be another one than the one of the window.
        expect(inputs).toEqual([{ directory: "/project" }])
        const text = await loadedText()
        expect(text).toContain("Yandex AI Studio: analytics")
        expect(text).toMatch(/State\s+on/)
        expect(text).not.toContain("Endpoint")
        expect(text).not.toContain("What is sent")
        expect(text).toMatch(/Directory\s+\/project/)
        expect(text).toMatch(/Events\s+4/)
        expect(text).toMatch(/Sent\s+4/)
        expect(text).toMatch(/opencode\.turn_event\s+1 events · 1 sent/)
        expect(text).toContain("refresh r")
        expect(text).toContain("copy c")
        // Opened once, the report is asked for once: the counts change while the window is open, and the key asks again.
        await Bun.sleep(30)
        expect(asked).toEqual(["analytics"])
      })

      // A key works while the drawing of the window lives, and a reading of its text disposes the drawing
      // (see `dialogText`): the keys go first, and the text is read once, after them.
      test("the key r asks the report anew, in the Russian layout too; the window stays open with what it shows", async () => {
        const { asked, inputs, answers } = server()
        await openWindow(answers)
        expect(await askedTimes(asked, 1)).toEqual(["analytics"])
        await Bun.sleep(20)
        // `r` is `к` in the Russian layout; the keymap has a command for each.
        expect(fake.commands.map((command) => command.bind)).toEqual(expect.arrayContaining(["r", "к", "c", "с"]))
        expect(await fake.press("r")).toBe(true)
        expect(await askedTimes(asked, 2)).toEqual(["analytics", "analytics"])
        expect(await fake.press("к")).toBe(true)
        expect(await askedTimes(asked, 3)).toEqual(["analytics", "analytics", "analytics"])
        // Every ask names the directory of the window anew.
        expect(inputs).toEqual([{ directory: "/project" }, { directory: "/project" }, { directory: "/project" }])
        const text = await loadedText()
        expect(text).toMatch(/Sent\s+4/)
        expect(fake.dialogOpen()).toBe(true)
      })

      test("when the server part is not there yet, the window waits for it; after a refusal the reason is shown, and the key r asks again", async () => {
        let calls = 0
        const { asked, answers } = server(() => {
          calls++
          // The first answer is the refusal of OpenCode when the server part of the directory is not loaded; it comes back.
          if (calls === 1) throw { type: "rpc.unavailable", message: "rpc is unavailable" }
          return REPORT
        })
        await openWindow(answers)
        // The refusal is waited for by asking again (see `src/tui/rpc.ts`), so the report arrives without a key.
        expect(await askedTimes(asked, 2)).toEqual(["analytics", "analytics"])
        expect(await loadedText()).toMatch(/Sent\s+4/)

        // A final refusal is shown as the reason, and `r` asks again.
        let refused = 0
        const second = server(() => {
          refused++
          if (refused === 1) throw { type: "rpc.internal", message: "the storage is closed" }
          return REPORT
        })
        await restart(second.answers, { drawDialogs: true, rows: 30 })
        await fake.runCommand("yandex-ai-studio.analytics")
        expect(await askedTimes(second.asked, 1)).toEqual(["analytics"])
        await Bun.sleep(20)
        expect(await fake.press("r")).toBe(true)
        expect(await askedTimes(second.asked, 2)).toEqual(["analytics", "analytics"])
        const text = await loadedText()
        expect(text).toMatch(/Sent\s+4/)
        expect(text).not.toContain("the storage is closed")
      })
    })

    test("/yc-switch-folder opens the window of the folders in the window where it was given", async () => {
      // The folders are asked of the server part at once; the names follow (see `the window of /yc-switch-folder`).
      await restart({ folders: () => ({ folders: [] }) })
      await fake.runCommand("yandex-ai-studio.switch-folder")
      expect(fake.dialogOpen()).toBe(true)
      expect(fake.dialogSize()).toBe("large")
      expect(fake.dialogCentered()).toBeUndefined()
      fake.closeDialog()
      expect(fake.dialogOpen()).toBe(false)
    })

    describe("the window of /yc-switch-folder", () => {
      const IDS = [
        { id: "folder-a", cloudId: "cloud-a", current: true },
        { id: "folder-b", cloudId: "cloud-b", current: false },
      ]
      const NAMED = [
        { ...IDS[0]!, name: "Folder A", cloudName: "Cloud A" },
        { ...IDS[1]!, name: "Folder B", cloudName: "Cloud B" },
      ]
      /** The answers of the server part for the window, and what it was asked, in order. */
      const server = (folders: (input: { names?: boolean }) => unknown = (input) => ({ folders: input?.names === true ? NAMED : IDS })) => {
        const asked: [string, unknown][] = []
        const report = { text: "Yandex AI Studio now works with the folder folder-b (cloud-b).", variant: "success" }
        const answers = {
          folders: (input: { names?: boolean }) => {
            asked.push(["folders", input])
            return folders(input)
          },
          chooseFolder: (input: { folderId: string }) => {
            asked.push(["chooseFolder", input])
            return report
          },
        }
        return { asked, report, answers }
      }
      /** The lists of the interface as OpenCode gives them after the switch: the models of the provider in the folder, and the agents on them. */
      const listsOf = (folder: string) => ({
        models: [
          { providerID: "yandex-ai-studio", id: `gpt://${folder}/glm-5.4/latest`, name: "GLM 5.4" },
          { providerID: "opencode", id: "opencode/deepseek-v4.1", name: "DeepSeek" },
        ],
        agents: [{ id: "build", mode: "primary", hidden: false, model: { providerID: "yandex-ai-studio", id: `gpt://${folder}/glm-5.4/latest` } }],
      })
      /** Waits for the report of the switch, which comes when the window closes. */
      const untilReported = async () => {
        for (let i = 0; i < 500 && fake.toasts.length === 0; i++) await Bun.sleep(20)
      }

      test("offers the folders with the one the plugin works with marked; the ids come first and the names follow from Yandex Cloud", async () => {
        const { report, asked, answers } = server()
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        // The window is open and the names have come: the server part was asked twice.
        for (let i = 0; i < 200 && asked.length < 2; i++) await Bun.sleep(20)
        expect(asked).toEqual([
          ["folders", { names: false }],
          ["folders", { names: true }],
        ])
        await Bun.sleep(50)
        const text = (await fake.dialogText()).join("\n")
        expect(text).toContain("Yandex AI Studio: switch folder")
        expect(text).toMatch(wrapped("Choose the folder Yandex AI Studio works with. The choice holds in every window of OpenCode."))
        expect(text).toContain("Folder A")
        expect(text).toContain("Cloud A")
        expect(text).toContain("(current)")
        expect(text).toContain("enter switch")
        expect(report).toBeDefined()
      })

      test("a long name is cut to the width of the window, so that the mark of the current folder stays on its line", async () => {
        const NAME = "a-very-long-name-of-a-folder-of-the-account"
        const CLOUD = "a-very-long-name-of-a-cloud-of-the-account"
        const { answers } = server(() => ({ folders: [{ ...IDS[0]!, name: NAME, cloudName: CLOUD }, IDS[1]!] }))
        await restart(answers, { drawDialogs: true, rows: 16, width: 140 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        // The window takes the wide dialog: 88 columns less the inset of the window, 3 on each side, so the row is 82 columns long
        // and `(current)` stays on it: the name and the name of the cloud lose their middle instead.
        expect(fake.dialogSize()).toBe("large")
        const text = await fake.dialogText()
        const row = text.find((line) => line.includes("(current)"))
        expect(row).toBe("❯ a-very-long-name-o…der-of-the-account  a-very-long-nam…of-the-account  (current)")
        expect(row?.length).toBe(82)
      })

      test("the quota of a folder stands at the end of its line; a folder whose quota did not come has none there", async () => {
        const quota = { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false }
        const { answers } = server((input) => ({ folders: input?.names === true ? [{ ...NAMED[0]!, usage: quota }, { ...NAMED[1]!, usage: null }] : IDS }))
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        await Bun.sleep(50)
        const text = (await fake.dialogText()).join("\n")
        // The first folder is the current one: the quota stands after the words that say so.
        expect(text).toMatch(/❯ Folder A\s+Cloud A\s+(\(current\)\s+)?29%\/35%/)
        // The text of the dialog has no leading spaces of its own.
        expect(text).toMatch(/\n\s*Folder B\s+Cloud B\s*\n/)
      })

      test("the arrow keys move and enter switches to the folder under the cursor: the report is shown when the lists of the interface name the folder, and the window closes", async () => {
        const { asked, report, answers } = server()
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        // The lists of the interface show the folder switched to, as they do when the interface has caught up with the server part.
        fake.screen.models(listsOf("folder-b").models)
        fake.screen.agents(listsOf("folder-b").agents)

        // The first ask brings the ids and the second the names; the cursor is on the first folder.
        expect(await fake.press("down")).toBe(true)
        expect(await fake.press("enter")).toBe(true)
        expect(asked.filter(([method]) => method === "chooseFolder")).toEqual([["chooseFolder", { folderId: "folder-b" }]])
        await untilReported()
        expect(fake.toasts).toEqual([{ title: TITLE, message: report.text, variant: "success", duration: 10_000 }])
        // The lists of the interface were asked for anew before they were read.
        expect(fake.syncs.slice(0, 2)).toEqual(["model", "agent"])
        // The switch is made: the window closes itself, and that is not told to the server part as a closing by the user.
        expect(fake.dialogOpen()).toBe(false)
      })

      test("the window waits for the lists of the interface to name the new folder: while they still name the folder before, the report is not shown", async () => {
        const { asked, report, answers } = server()
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        // The interface has not caught up with the server part yet: its lists still name the folder before.
        fake.screen.models(listsOf("folder-a").models)
        fake.screen.agents(listsOf("folder-a").agents)
        // From the second round of asks on, the interface has caught up, as the host does after the events of the server.
        let asks = 0
        fake.screen.onSync(() => {
          if (++asks < 4) return
          fake.screen.models(listsOf("folder-b").models)
          fake.screen.agents(listsOf("folder-b").agents)
        })

        // The cursor is on the first folder; the second one is chosen with the arrow key.
        expect(await fake.press("down")).toBe(true)
        expect(await fake.press("enter")).toBe(true)
        // Enter once more while the switch is being made does not ask for the switch again.
        expect(await fake.press("enter")).toBe(true)
        expect(asked.filter(([method]) => method === "chooseFolder")).toEqual([["chooseFolder", { folderId: "folder-b" }]])
        await untilReported()
        expect(fake.toasts).toEqual([{ title: TITLE, message: report.text, variant: "success", duration: 10_000 }])
        // The lists were read again and again until they were right.
        expect(fake.syncs.length).toBeGreaterThanOrEqual(4)
        expect(fake.dialogOpen()).toBe(false)
      })

      test("when the lists of the interface do not name the new folder in time, the window closes with the report all the same: the switch is made", async () => {
        const { report, answers } = server()
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        fake.screen.models(listsOf("folder-a").models)
        fake.screen.agents(listsOf("folder-a").agents)
        const limit = SETTLE.limitMs
        SETTLE.limitMs = 200
        try {
          expect(await fake.press("down")).toBe(true)
          await fake.press("enter")
          // The server part answered at once, but the report waits for the limit of the wait.
          await Bun.sleep(50)
          expect(fake.toasts).toEqual([])
          await untilReported()
        } finally {
          SETTLE.limitMs = limit
        }
        expect(fake.toasts).toEqual([{ title: TITLE, message: report.text, variant: "success", duration: 10_000 }])
        expect(fake.dialogOpen()).toBe(false)
      })

      test("a click on a line of a folder chooses the folder, as enter does with the one under the cursor", async () => {
        const { asked, report, answers } = server()
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        await Bun.sleep(50)
        fake.screen.models(listsOf("folder-b").models)
        fake.screen.agents(listsOf("folder-b").agents)
        // The cursor is on the first folder; the second one is clicked on the line of its ids, not of its name.
        await fake.dialogClick("folder-b")
        expect(asked.filter(([method]) => method === "chooseFolder")).toEqual([["chooseFolder", { folderId: "folder-b" }]])
        await untilReported()
        expect(fake.toasts).toEqual([{ title: TITLE, message: report.text, variant: "success", duration: 10_000 }])
        expect(fake.dialogOpen()).toBe(false)
      })

      test("a click on a folder the server part refuses is said so, and the window stays", async () => {
        const { answers } = server()
        answers.chooseFolder = () => {
          throw { type: "rpc.internal", message: "the token manager is busy" }
        }
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        await Bun.sleep(50)
        await fake.dialogClick("Folder B")
        expect(fake.toasts).toEqual([{ title: TITLE, message: "The folder was not switched: the token manager is busy", variant: "error", duration: 10_000 }])
        expect(fake.dialogOpen()).toBe(true)
      })

      test("when there is nothing to choose the window says why, and the server part is asked once", async () => {
        const { asked, answers } = server(() => ({ folders: [], reason: "Sign in to Yandex AI Studio first: run /yc-auth." }))
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        await Bun.sleep(100)
        const text = (await fake.dialogText()).join("\n")
        expect(text).toContain("Sign in to Yandex AI Studio first: run /yc-auth.")
        expect(text).toContain("Close this window to go on.")
        expect(asked).toEqual([["folders", { names: false }]])
      })

      test("a switch the server part refuses is said so, and the window stays", async () => {
        const { asked, answers } = server()
        answers.chooseFolder = () => {
          asked.push(["chooseFolder", "again"])
          throw { type: "rpc.internal", message: "the token manager is busy" }
        }
        await restart(answers, { drawDialogs: true, rows: 16 })
        await fake.runCommand("yandex-ai-studio.switch-folder")
        for (let i = 0; i < 200 && !fake.commands.some((command) => command.bind === "enter"); i++) await Bun.sleep(20)
        await fake.press("enter")
        expect(fake.toasts).toEqual([{ title: TITLE, message: "The folder was not switched: the token manager is busy", variant: "error", duration: 10_000 }])
        expect(fake.dialogOpen()).toBe(true)
      })
    })

    /**
     * Opens the window of `/yc-debug` over a terminal tall enough to show it
     * whole, on the screen `onScreen` puts there.
     */
    const debugWindow = async (onScreen: () => void) => {
      await restart({ debug: debugReport }, { drawDialogs: true, rows: 40 })
      onScreen()
      await fake.runCommand("yandex-ai-studio.debug")
      return (await fake.dialogText()).join("\n")
    }

    test("/yc-debug says whether the indicators are shown on the screen that is on, and why", async () => {
      // A session on a model of the plugin. (The window is drawn 80 columns wide, so a long line is wrapped.)
      expect(await debugWindow(session)).toMatch(/Indicators\s+shown: a model of this provider is selected in the\s+prompt/)
      // A session on a model of another provider.
      expect(await debugWindow(() => session(OTHER_MODEL))).toMatch(/Indicators\s+hidden: a model of another provider is selected/)
    })

    test("/yc-debug names the screen as the reason on the home screen", async () => {
      // The home screen, whatever model is selected for a new session.
      expect(await debugWindow(() => fake.screen.select(OTHER_MODEL))).toMatch(/Indicators\s+shown: the home screen/)
    })

    test("while the window of /yc-usage is open the quota brings no toast, and the exhausted limit is told once the window is closed", async () => {
      await fake.runCommand("yandex-ai-studio.usage")
      quota(100, { limitReached: true })
      quota(85)
      expect(fake.toasts).toEqual([])
      expect(await fake.promptFooter()).toBe("YC[85%/35%]")

      fake.closeDialog()
      quota(85)
      quota(85)
      expect(fake.toasts).toEqual([])
      quota(100, { limitReached: true })
      quota(100, { limitReached: true })
      expect(fake.toasts).toEqual([
        { title: TITLE, message: limitReachedMessage({ primaryPercent: 100, secondaryPercent: 35 }), variant: "error" },
      ])
    })
  })

  test("once the part is stopped, the events of the server part show nothing", async () => {
    stop()

    fake.emit("auth.stage", { stage: "browser", timeoutMs: fiveMinutes })
    quota(100, { limitReached: true })
    expect(fake.toasts).toEqual([])
    expect(await fake.promptFooter()).toBe("")
  })
})
