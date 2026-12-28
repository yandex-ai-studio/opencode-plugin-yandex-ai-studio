/**
 * The sign-in under the real `opencode run` (the `opencode` from PATH).
 *
 * The sign-in server and the API of IAM are a fake on 127.0.0.1
 * (`test/helpers/fake-oauth.ts`), started for the sandbox of every test, and
 * the browser is a script (`test/helpers/fake-browser.mjs`) that the plugin
 * is told to start through the environment variable `BROWSER`. The real
 * browser is never opened.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { expectNetworkIsolated } from "../../helpers/isolation.js"
import { CAN_RUN, FOLDER, MODEL, PROVIDER, runOpenCode, sandbox, startFakeStudio, type RunResult } from "./helpers.js"

let studio: ReturnType<typeof startFakeStudio>
let box: ReturnType<typeof sandbox>

beforeEach(() => {
  studio = startFakeStudio()
  box = sandbox()
})

afterEach(() => {
  studio.close()
  box.cleanup()
})

/** `opencode run` with the sign-in pointed at the fake server of the sandbox; the browser is told what to do. */
function ask(browser: Record<string, string> = {}, options: Record<string, unknown> = {}): Promise<RunResult> {
  box.setOptions({ ...options, baseURL: studio.baseURL, folderId: FOLDER })
  return runOpenCode(["run", "--standalone", "-m", `${PROVIDER}/${MODEL}`, "hi"], box.env(browser), box.dir)
}

/** The log of the plugin in the data directory of this OpenCode. */
const pluginLog = () => Bun.file(join(box.dir, "data", "opencode", "log", "opencode-plugin-yandex-ai-studio.log")).text()

/** The request of the conversation itself (not the request for the title of the session). */
const mainChats = () => studio.requests.filter((request) => request.method === "POST" && Array.isArray((request.body as { tools?: unknown }).tools))
const tokenRequests = () => box.signIn.requests.filter((request) => request.path === "/oauth/token")

describe.skipIf(!CAN_RUN)("opencode run with the sign-in through the browser", () => {
  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("the first run signs in through the browser and keeps the refresh token", async () => {
    const result = await ask()

    // The sign-in goes on while the run starts, and the run looks its model up about when the sign-in ends: whether
    // the model is there by then is decided by milliseconds (seen live: 10–14 ms), and the fake browser may lose or win
    // that race. Both endings are right. With a real browser a person takes seconds, and the first run has no model.
    if (result.code === 1) {
      expect(result.stderr).toContain("Model unavailable")
      expect(mainChats()).toEqual([])
    } else {
      expect(result.code).toBe(0)
      expect(result.stdout).toContain("pong")
      // The request to AI Studio carries a token the sign-in server issued and still accepts.
      const authorization = mainChats()[0]?.headers.authorization
      expect(authorization).toMatch(/^Bearer t1\./)
      expect(box.signIn.accepts(authorization?.slice(7))).toBe(true)
    }
    // That the start of OpenCode is not held for the browser is checked below with a browser that never signs in.
    // The browser was sent to the sign-in server, and the code was exchanged for the tokens.
    expect(box.browserOpens()).toBe(1)
    expect(box.signIn.requests.filter((request) => request.path === "/oauth/authorize")).toHaveLength(1)
    expect(tokenRequests()[0]?.body).toMatchObject({ grant_type: "authorization_code" })
    // The key of the sign-in is in the data directory of OpenCode.
    expect(existsSync(join(box.dir, "data", "opencode", "plugin", "yandex-ai-studio", "dpop-key.json"))).toBe(true)
    // Nothing of the sign-in that is a secret is in the log of the plugin.
    const log = await pluginLog()
    expect(log).not.toContain("/oauth/authorize?")
    expect(log).toContain('message="token refreshed"')
  })

  test("the next run needs no browser: the token is refreshed with the saved refresh token, and the answer comes", async () => {
    // The token of the first run ends a second after it was issued, so that the next one has to be refreshed. How
    // that run ended is not checked here: it is the race of the first test, and the run is made for its saved sign-in.
    await ask({}, { tokenTtlMs: 1_000 })
    const first = tokenRequests().length
    await Bun.sleep(1_100)
    // The browser now stays open: were it needed, the run would not sign in.
    const second = await ask({ FAKE_BROWSER: "never" }, { tokenTtlMs: 60_000 })

    expect(second.code).toBe(0)
    expect(second.stdout).toContain("pong")
    expect(tokenRequests().length).toBe(first + 1)
    expect(tokenRequests().at(-1)?.body).toMatchObject({ grant_type: "refresh_token" })
    expect(box.browserOpens()).toBe(1)
    // The request to AI Studio carries a token the sign-in server issued and still accepts.
    const authorization = mainChats().at(-1)?.headers.authorization
    expect(authorization).toMatch(/^Bearer t1\./)
    expect(box.signIn.accepts(authorization?.slice(7))).toBe(true)
  })

  test("the start of OpenCode is not held for the browser: the run ends while the sign-in is still waited for", async () => {
    // The browser stays open and nobody signs in. Were the plugin to hold the start of OpenCode for the sign-in,
    // the run would wait for it: up to 5 s, the limit setup() may wait for the first model listing.
    const browserLog = join(box.dir, "browser.log")
    const result = await ask({ FAKE_BROWSER: "never", FAKE_BROWSER_LOG: browserLog })

    expect(result.code).toBe(1)
    expect(result.stderr).toContain("Model unavailable")
    expect(result.seconds).toBeLessThan(5)
    // The browser was asked to open the sign-in, and nothing more came of it.
    expect(readFileSync(browserLog, "utf8").trim().split("\n")).toHaveLength(1)
    expect(box.signIn.requests).toEqual([])
  })

  test("a program that finds no browser ends the attempt at once; the sign-in server is asked for nothing", async () => {
    const result = await ask({ FAKE_BROWSER: "fail" })

    expect(result.code).not.toBe(0)
    expect(box.signIn.requests).toEqual([])
    expect(box.browserOpens()).toBe(1)
  })
})
