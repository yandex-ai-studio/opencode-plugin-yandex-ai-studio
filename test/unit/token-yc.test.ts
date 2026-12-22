// The token source of the Yandex Cloud CLI on its own: what it promises to the manager of the token.
import { describe, expect, test } from "bun:test"
import { createYcTokenSource, YcCancelledError } from "../../src/token-yc.js"
import { FakeChild } from "./helpers/fake-yc.js"

/** The source over one fake child: every start of `yc` is this child. */
function sourceOver(child: FakeChild, profile?: string) {
  return createYcTokenSource(
    { profile, interactiveTimeoutMs: 300_000, spawn: (() => child) as never },
    { debug: () => {} },
  )
}

describe("the token source of the Yandex Cloud CLI", () => {
  test("the token is what yc prints, and the event of the source names the profile", async () => {
    const child = new FakeChild()
    const source = sourceOver(child, "sandbox")
    const pending = source.acquire({ browserOpen: () => {} })

    expect(source.event).toEqual({ profile: "sandbox" })
    child.stdout.emit("data", Buffer.from("t0ken-from-yc\n", "utf8"))
    child.emit("close", 0)
    expect(await pending).toBe("t0ken-from-yc")
  })

  test("as soon as yc opens the browser, the source tells the manager and gives it the function that stops yc", async () => {
    const child = new FakeChild()
    const source = sourceOver(child)
    const stops: Array<() => void> = []
    const pending = source.acquire({ browserOpen: (stop) => stops.push(stop) })
    expect(stops).toEqual([])

    child.stderr.emit("data", Buffer.from("You are going to be authenticated in the web site that will be opened", "utf8"))
    expect(stops).toHaveLength(1)
    // The marker may come again: the manager is told once per attempt.
    child.stderr.emit("data", Buffer.from("You are going to be authenticated in the web site that will be opened", "utf8"))
    expect(stops).toHaveLength(1)

    // What the manager calls when the user cancels: yc is stopped, and the attempt is not a failure of yc.
    stops[0]()
    expect(child.killed).toBe(true)
    expect(await pending.catch((e: unknown) => e)).toBeInstanceOf(YcCancelledError)
  })

  test("a new attempt forgets the cancellation of the previous one", async () => {
    const child = new FakeChild()
    const source = sourceOver(child)
    let stop: (() => void) | undefined
    const first = source.acquire({ browserOpen: (given) => (stop = given) })
    child.stderr.emit("data", Buffer.from("You are going to be authenticated in the web site that will be opened", "utf8"))
    stop!()
    await first.catch(() => {})
    await Bun.sleep(10)

    const second = source.acquire({ browserOpen: () => {} })
    child.stdout.emit("data", Buffer.from("t0ken-after-a-cancel\n", "utf8"))
    child.emit("close", 0)
    expect(await second).toBe("t0ken-after-a-cancel")
  })
})
