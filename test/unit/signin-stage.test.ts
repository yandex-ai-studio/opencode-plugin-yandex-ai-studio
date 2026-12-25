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

const CLOSED: SignInStage = { stage: "closed", method: "yc" }
const BROWSER: SignInStage = { stage: "browser", method: "yc", timeoutMs: 5_000 }
const ACCOUNT: SignInStage = { stage: "account", method: "yc" }
const RETRY: SignInStage = { stage: "retry", method: "yc", reason: "asked again" }
const ERROR: SignInStage = { stage: "error", method: "yc", reason: "no token", timedOut: false }

const step = (changes: Record<string, unknown>): SignInStep => changes as SignInStep

describe("the stage of the window of the sign-in", () => {
  test("the names of the stages", () => {
    expect(SIGN_IN_STAGES).toEqual(["closed", "browser", "account", "retry", "error"])
  })

  describe("nextStage()", () => {
    test("the browser opened for the sign-in: the stage is `browser`, whatever the stage was", () => {
      expect(nextStage(CLOSED, step({ kind: "browser", method: "yc", timeoutMs: 5_000, profile: "sandbox" }))).toEqual({
        stage: "browser",
        method: "yc",
        profile: "sandbox",
        timeoutMs: 5_000,
      })
      // Without the option `profile` there is no field: the contract carries no field without a value.
      expect(nextStage(BROWSER, step({ kind: "browser", method: "oauth", timeoutMs: 1 }))).toEqual({ stage: "browser", method: "oauth", timeoutMs: 1 })
      // The reason of the failure before is gone.
      expect(nextStage(ERROR, step({ kind: "browser", method: "yc", timeoutMs: 5_000 }))).toEqual(BROWSER)
    })

    test("there is a token (`done`): the stage is `closed`, and a window that is closed is left alone", () => {
      expect(nextStage(BROWSER, step({ kind: "done", method: "yc" }))).toEqual(CLOSED)
      expect(nextStage(ACCOUNT, step({ kind: "done", method: "yc" }))).toEqual(CLOSED)
      expect(nextStage(RETRY, step({ kind: "done", method: "yc" }))).toEqual(CLOSED)
      expect(nextStage(ERROR, step({ kind: "done", method: "yc" }))).toEqual(CLOSED)
      // The user closed the window, and the sign-in that was waited for is cancelled by that: the record keeps saying so.
      expect(nextStage(CLOSED, step({ kind: "done", method: "yc" }))).toBeUndefined()
      expect(nextStage({ stage: "closed", method: "yc", cancelled: true }, step({ kind: "done", method: "yc" }))).toBeUndefined()
    })

    test("the attempt failed while the window was open: the stage is `error` with the reason", () => {
      expect(nextStage(BROWSER, step({ kind: "failed", method: "yc", reason: "no token", timedOut: true, cancelled: false }))).toEqual({
        stage: "error",
        method: "yc",
        reason: "no token",
        timedOut: true,
      })
      expect(nextStage(undefined, step({ kind: "failed", method: "yc", reason: "no token", timedOut: false, cancelled: false }))).toBeUndefined()
    })

    test("the attempt failed while the window was closed: nothing changes, the failure is told by a toast", () => {
      expect(nextStage(CLOSED, step({ kind: "failed", method: "yc", reason: "no token", timedOut: false, cancelled: false }))).toBeUndefined()
    })

    test("the user stopped the sign-in (`failed`, cancelled): the stage is `closed`, and there is nothing to show", () => {
      expect(nextStage(BROWSER, step({ kind: "failed", method: "yc", reason: "cancelled", timedOut: false, cancelled: true }))).toEqual(CLOSED)
      expect(nextStage(ACCOUNT, step({ kind: "failed", method: "yc", reason: "cancelled", timedOut: false, cancelled: true }))).toEqual(CLOSED)
      expect(nextStage(RETRY, step({ kind: "failed", method: "yc", reason: "cancelled", timedOut: false, cancelled: true }))).toEqual(CLOSED)
    })

    test("the user closed the window (`closed`)", () => {
      // While the browser was open: the sign-in is cancelled, and the stage says so.
      expect(nextStage(BROWSER, step({ kind: "closed", method: "yc" }))).toEqual({ stage: "closed", method: "yc", cancelled: true })
      // While the account of the token was waited for, and while a request was asked again: the same.
      expect(nextStage(ACCOUNT, step({ kind: "closed", method: "yc" }))).toEqual({ stage: "closed", method: "yc", cancelled: true })
      expect(nextStage(RETRY, step({ kind: "closed", method: "yc" }))).toEqual({ stage: "closed", method: "yc", cancelled: true })
      // While the reason of a failure was shown: nothing was waited for.
      expect(nextStage(ERROR, step({ kind: "closed", method: "yc" }))).toEqual(CLOSED)
      // The window is closed already: nothing changes, and the record keeps what it says.
      expect(nextStage(CLOSED, step({ kind: "closed", method: "yc" }))).toBeUndefined()
      expect(nextStage({ stage: "closed", method: "yc", cancelled: true }, step({ kind: "closed", method: "yc" }))).toBeUndefined()
    })

    test("there is a token (`account`): the stage is `account` while the window is open; a closed window is not opened", () => {
      expect(nextStage(BROWSER, step({ kind: "account", method: "yc" }))).toEqual(ACCOUNT)
      expect(nextStage(RETRY, step({ kind: "account", method: "yc" }))).toEqual(ACCOUNT)
      // A quiet sign-in opens no window for a request that may answer at once.
      expect(nextStage(CLOSED, step({ kind: "account", method: "yc" }))).toBeUndefined()
      expect(nextStage(undefined, step({ kind: "account", method: "yc" }))).toBeUndefined()
    })

    test("a request for the account failed (`retry`): the stage is `retry`, and the window opens when it was closed", () => {
      expect(nextStage(BROWSER, step({ kind: "retry", method: "yc", reason: "asked again" }))).toEqual(RETRY)
      expect(nextStage(RETRY, step({ kind: "retry", method: "yc", reason: "asked again later" }))).toEqual({ ...RETRY, reason: "asked again later" })
      expect(nextStage(CLOSED, step({ kind: "retry", method: "yc", reason: "asked again" }))).toEqual(RETRY)
    })
  })

  test("windowOpen(): the window is open in every stage but `closed`", () => {
    expect(windowOpen(undefined)).toBe(false)
    expect(windowOpen(CLOSED)).toBe(false)
    expect(windowOpen(BROWSER)).toBe(true)
    expect(windowOpen(ACCOUNT)).toBe(true)
    expect(windowOpen(RETRY)).toBe(true)
    expect(windowOpen(ERROR)).toBe(true)
  })

  test("sameSignInStage(): the moment of writing and the order of the fields do not matter; every field does", () => {
    const stored: StoredSignInStage = { at: 1, timeoutMs: 5_000, method: "yc", stage: "browser" }
    expect(sameSignInStage(stored, BROWSER)).toBe(true)
    expect(sameSignInStage(stored, { ...stored, at: 2 })).toBe(true)
    expect(sameSignInStage(BROWSER, { ...BROWSER, profile: "sandbox" })).toBe(false)
    expect(sameSignInStage(CLOSED, { stage: "closed", method: "yc", cancelled: true })).toBe(false)
    expect(sameSignInStage(CLOSED, { stage: "closed", method: "oauth" })).toBe(false)
    expect(sameSignInStage(undefined, undefined)).toBe(true)
    expect(sameSignInStage(CLOSED, undefined)).toBe(false)
  })

  test("withoutTime(): the moment of writing stays in the storage", () => {
    expect(withoutTime({ ...BROWSER, at: 7 })).toEqual(BROWSER)
    expect(withoutTime(BROWSER)).toEqual(BROWSER)
  })

  describe("readSignInStage()", () => {
    test("every stage as the storage keeps it", () => {
      expect(readSignInStage({ stage: "closed", method: "yc", at: 1 }, "yc")).toEqual({ stage: "closed", method: "yc", at: 1 })
      expect(readSignInStage({ stage: "closed", method: "yc", cancelled: true, at: 1 }, "yc")).toEqual({ stage: "closed", method: "yc", cancelled: true, at: 1 })
      // A value that is not `true` is no cancellation.
      expect(readSignInStage({ stage: "closed", method: "yc", cancelled: "yes", at: 1 }, "yc")).toEqual({ stage: "closed", method: "yc", at: 1 })
      expect(readSignInStage({ stage: "browser", method: "oauth", timeoutMs: 5, at: 1 }, "oauth")).toEqual({ stage: "browser", method: "oauth", timeoutMs: 5, at: 1 })
      expect(readSignInStage({ stage: "account", method: "yc", at: 1 }, "yc")).toEqual({ stage: "account", method: "yc", at: 1 })
      expect(readSignInStage({ stage: "retry", method: "yc", reason: "again", at: 1 }, "yc")).toEqual({ stage: "retry", method: "yc", reason: "again", at: 1 })
      expect(readSignInStage({ stage: "error", method: "yc", reason: "no token", timedOut: true, at: 1 }, "yc")).toEqual({
        stage: "error",
        method: "yc",
        reason: "no token",
        timedOut: true,
        at: 1,
      })
    })

    test("a record of another way of signing in is no stage of this plugin", () => {
      expect(readSignInStage({ stage: "browser", method: "yc", timeoutMs: 5, at: 1 }, "oauth")).toBeUndefined()
    })

    test("a damaged record is no stage", () => {
      for (const record of [
        undefined,
        null,
        "browser",
        {},
        { stage: "browser", method: "yc", timeoutMs: 5 },
        { stage: "browser", method: "yc", at: 1 },
        { stage: "browser", method: "yc", timeoutMs: "5", at: 1 },
        { stage: "closed", method: "yc", at: "1" },
        { stage: "retry", method: "yc", at: 1 },
        { stage: "error", method: "yc", reason: "no token", at: 1 },
        { stage: "error", method: "yc", timedOut: true, at: 1 },
        { stage: "account", method: "yc" },
        { stage: "choose", method: "yc", at: 1 },
      ]) {
        expect(readSignInStage(record, "yc")).toBeUndefined()
      }
    })
  })
})
