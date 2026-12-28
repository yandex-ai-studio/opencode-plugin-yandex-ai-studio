/**
 * The life of the window of the sign-in (`src/signin-stage.ts`): the stage
 * after every step, as a pure function, so the rules of the window can be
 * checked without the TUI runtime and without the storage.
 */
import { describe, expect, test } from "bun:test"
import {
  nextStage,
  readSignInStage,
  sameSignInStage,
  SIGN_IN_STAGES,
  windowOpen,
  withoutTime,
  type SignInStage,
  type SignInStep,
  type StoredSignInStage,
} from "../../src/signin-stage.js"

const CLOSED: SignInStage = { stage: "closed" }
const BROWSER: SignInStage = { stage: "browser", timeoutMs: 5_000 }
const ACCOUNT: SignInStage = { stage: "account" }
const FOLDERS = [
  { id: "folder-one", cloudId: "cloud-one", name: "Folder One", cloudName: "Cloud One" },
  { id: "folder-two", cloudId: "cloud-two" },
]
const CHOOSE: SignInStage = { stage: "choose", folders: FOLDERS }
const RETRY: SignInStage = { stage: "retry", reason: "asked again" }
const ERROR: SignInStage = { stage: "error", reason: "no token", timedOut: false }

const step = (changes: Record<string, unknown>): SignInStep => changes as SignInStep

describe("the stage of the window of the sign-in", () => {
  test("the names of the stages", () => {
    expect(SIGN_IN_STAGES).toEqual(["closed", "browser", "account", "choose", "retry", "error"])
  })

  describe("nextStage()", () => {
    test("the browser opened for the sign-in: the stage is `browser`, whatever the stage was", () => {
      expect(nextStage(CLOSED, step({ kind: "browser", timeoutMs: 5_000 }))).toEqual(BROWSER)
      expect(nextStage(BROWSER, step({ kind: "browser", timeoutMs: 1 }))).toEqual({ stage: "browser", timeoutMs: 1 })
      // The reason of the failure before is gone.
      expect(nextStage(ERROR, step({ kind: "browser", timeoutMs: 5_000 }))).toEqual(BROWSER)
    })

    test("there is a token (`done`): the stage is `closed`, and a window that is closed is left alone", () => {
      expect(nextStage(BROWSER, step({ kind: "done" }))).toEqual(CLOSED)
      expect(nextStage(ACCOUNT, step({ kind: "done" }))).toEqual(CLOSED)
      expect(nextStage(RETRY, step({ kind: "done" }))).toEqual(CLOSED)
      expect(nextStage(CHOOSE, step({ kind: "done" }))).toEqual(CLOSED)
      expect(nextStage(ERROR, step({ kind: "done" }))).toEqual(CLOSED)
      // The user closed the window, and the sign-in that was waited for is cancelled by that: the record keeps saying so.
      expect(nextStage(CLOSED, step({ kind: "done" }))).toBeUndefined()
      expect(nextStage({ stage: "closed", cancelled: true }, step({ kind: "done" }))).toBeUndefined()
    })

    test("the attempt failed while the window was open: the stage is `error` with the reason", () => {
      expect(nextStage(BROWSER, step({ kind: "failed", reason: "no token", timedOut: true, cancelled: false }))).toEqual({
        stage: "error",
        reason: "no token",
        timedOut: true,
      })
      expect(nextStage(undefined, step({ kind: "failed", reason: "no token", timedOut: false, cancelled: false }))).toBeUndefined()
    })

    test("the attempt failed while the window was closed: nothing changes, the failure is told by a toast", () => {
      expect(nextStage(CLOSED, step({ kind: "failed", reason: "no token", timedOut: false, cancelled: false }))).toBeUndefined()
    })

    test("the user stopped the sign-in (`failed`, cancelled): the stage is `closed`, and there is nothing to show", () => {
      expect(nextStage(BROWSER, step({ kind: "failed", reason: "cancelled", timedOut: false, cancelled: true }))).toEqual(CLOSED)
      expect(nextStage(ACCOUNT, step({ kind: "failed", reason: "cancelled", timedOut: false, cancelled: true }))).toEqual(CLOSED)
      expect(nextStage(CHOOSE, step({ kind: "failed", reason: "cancelled", timedOut: false, cancelled: true }))).toEqual(CLOSED)
      expect(nextStage(RETRY, step({ kind: "failed", reason: "cancelled", timedOut: false, cancelled: true }))).toEqual(CLOSED)
    })

    test("the user closed the window (`closed`)", () => {
      // While the browser was open: the sign-in is cancelled, and the stage says so.
      expect(nextStage(BROWSER, step({ kind: "closed" }))).toEqual({ stage: "closed", cancelled: true })
      // While the account of the token was waited for, while a folder was to be chosen, and while a request was asked again: the same.
      expect(nextStage(ACCOUNT, step({ kind: "closed" }))).toEqual({ stage: "closed", cancelled: true })
      expect(nextStage(CHOOSE, step({ kind: "closed" }))).toEqual({ stage: "closed", cancelled: true })
      expect(nextStage(RETRY, step({ kind: "closed" }))).toEqual({ stage: "closed", cancelled: true })
      // While the reason of a failure was shown: nothing was waited for.
      expect(nextStage(ERROR, step({ kind: "closed" }))).toEqual(CLOSED)
      // The window is closed already: nothing changes, and the record keeps what it says.
      expect(nextStage(CLOSED, step({ kind: "closed" }))).toBeUndefined()
      expect(nextStage({ stage: "closed", cancelled: true }, step({ kind: "closed" }))).toBeUndefined()
    })

    test("there is a token (`account`): the stage is `account` while the window is open; a closed window is not opened", () => {
      expect(nextStage(BROWSER, step({ kind: "account" }))).toEqual(ACCOUNT)
      expect(nextStage(RETRY, step({ kind: "account" }))).toEqual(ACCOUNT)
      // The window is not opened for a request that may answer at once.
      expect(nextStage(CLOSED, step({ kind: "account" }))).toBeUndefined()
      expect(nextStage(undefined, step({ kind: "account" }))).toBeUndefined()
    })

    test("a request for the account failed (`retry`): the stage is `retry`, and the window opens when it was closed", () => {
      expect(nextStage(BROWSER, step({ kind: "retry", reason: "asked again" }))).toEqual(RETRY)
      expect(nextStage(RETRY, step({ kind: "retry", reason: "asked again later" }))).toEqual({ ...RETRY, reason: "asked again later" })
      expect(nextStage(CLOSED, step({ kind: "retry", reason: "asked again" }))).toEqual(RETRY)
    })

    test("the account has several folders (`choose`): the window offers them, and opens when it was closed: nothing goes on without the choice", () => {
      const offered = step({ kind: "choose", folders: FOLDERS })
      expect(nextStage(ACCOUNT, offered)).toEqual(CHOOSE)
      expect(nextStage(RETRY, offered)).toEqual(CHOOSE)
      expect(nextStage(CLOSED, offered)).toEqual(CHOOSE)
      expect(nextStage(undefined, offered)).toEqual(CHOOSE)
      // The names came: the stage is written anew with them, the window stays open.
      expect(nextStage(CHOOSE, step({ kind: "choose", folders: [FOLDERS[0]] }))).toEqual({ stage: "choose", folders: [FOLDERS[0]] })
    })
  })

  test("windowOpen(): the window is open in every stage but `closed`", () => {
    expect(windowOpen(undefined)).toBe(false)
    expect(windowOpen(CLOSED)).toBe(false)
    expect(windowOpen(BROWSER)).toBe(true)
    expect(windowOpen(ACCOUNT)).toBe(true)
    expect(windowOpen(CHOOSE)).toBe(true)
    expect(windowOpen(RETRY)).toBe(true)
    expect(windowOpen(ERROR)).toBe(true)
  })

  test("sameSignInStage(): the moment of writing and the order of the fields do not matter; every field does", () => {
    const stored: StoredSignInStage = { at: 1, timeoutMs: 5_000, stage: "browser" }
    expect(sameSignInStage(stored, BROWSER)).toBe(true)
    expect(sameSignInStage(stored, { ...stored, at: 2 })).toBe(true)
    expect(sameSignInStage(BROWSER, { ...BROWSER, timeoutMs: 1 })).toBe(false)
    expect(sameSignInStage(CLOSED, { stage: "closed", cancelled: true })).toBe(false)
    expect(sameSignInStage(undefined, undefined)).toBe(true)
    expect(sameSignInStage(CLOSED, undefined)).toBe(false)
  })

  test("withoutTime(): the moment of writing stays in the storage", () => {
    expect(withoutTime({ ...BROWSER, at: 7 })).toEqual(BROWSER)
    expect(withoutTime(BROWSER)).toEqual(BROWSER)
  })

  describe("readSignInStage()", () => {
    test("every stage as the storage keeps it", () => {
      expect(readSignInStage({ stage: "closed", at: 1 })).toEqual({ stage: "closed", at: 1 })
      expect(readSignInStage({ stage: "closed", cancelled: true, at: 1 })).toEqual({ stage: "closed", cancelled: true, at: 1 })
      // A value that is not `true` is no cancellation.
      expect(readSignInStage({ stage: "closed", cancelled: "yes", at: 1 })).toEqual({ stage: "closed", at: 1 })
      expect(readSignInStage({ stage: "browser", timeoutMs: 5, at: 1 })).toEqual({ stage: "browser", timeoutMs: 5, at: 1 })
      expect(readSignInStage({ stage: "account", at: 1 })).toEqual({ stage: "account", at: 1 })
      expect(readSignInStage({ stage: "choose", folders: FOLDERS, at: 1 })).toEqual({ stage: "choose", folders: FOLDERS, at: 1 })
      // A folder without a name is still one; a name that is not text makes the record damaged.
      expect(readSignInStage({ stage: "choose", folders: [{ id: "f", cloudId: "c" }], at: 1 })).toEqual({
        stage: "choose",
        folders: [{ id: "f", cloudId: "c" }],
        at: 1,
      })
      expect(readSignInStage({ stage: "choose", folders: [{ id: "f", cloudId: "c", name: 7 }], at: 1 })).toBeUndefined()
      expect(readSignInStage({ stage: "retry", reason: "again", at: 1 })).toEqual({ stage: "retry", reason: "again", at: 1 })
      expect(readSignInStage({ stage: "error", reason: "no token", timedOut: true, at: 1 })).toEqual({
        stage: "error",
        reason: "no token",
        timedOut: true,
        at: 1,
      })
    })

    test("the record of the versions that named the way of signing in", () => {
      // Older versions wrote the name of their way into the record; it is not looked at, and the stage is taken.
      expect(readSignInStage({ stage: "browser", method: "oauth", timeoutMs: 5, at: 1 })).toEqual({ stage: "browser", timeoutMs: 5, at: 1 })
      expect(readSignInStage({ stage: "browser", method: "yc", timeoutMs: 5, at: 1 })).toEqual({ stage: "browser", timeoutMs: 5, at: 1 })
      expect(readSignInStage({ stage: "closed", method: "yc", at: 1 })).toEqual({ stage: "closed", at: 1 })
    })

    test("a damaged record is no stage", () => {
      for (const record of [
        undefined,
        null,
        "browser",
        {},
        { stage: "browser", timeoutMs: 5 },
        { stage: "browser", at: 1 },
        { stage: "browser", timeoutMs: "5", at: 1 },
        { stage: "closed", at: "1" },
        { stage: "retry", at: 1 },
        { stage: "error", reason: "no token", at: 1 },
        { stage: "error", timedOut: true, at: 1 },
        { stage: "account" },
        { stage: "choose", at: 1 },
        { stage: "choose", folders: [], at: 1 },
        { stage: "choose", folders: [{ id: "f" }], at: 1 },
        { stage: "choose", folders: "f", at: 1 },
      ]) {
        expect(readSignInStage(record)).toBeUndefined()
      }
    })
  })
})
