/**
 * The model of new sessions under the real `opencode run` (the `opencode`
 * from PATH): the plugin gives its model to the agents without a model of
 * their own, so a run that names no model asks the models of the plugin, and
 * no model of OpenCode itself. The model is the one of the newest session of
 * the provider when the provider offers it — the choice of the user — and the
 * one the plugin prefers without such a session. Everything the plugin talks
 * to is faked like in `aistudio.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CAN_RUN, FOLDER, runOpenCode, sandbox, startFakeStudio, type RecordedRequest } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

const MINUTE = 60_000
/** The model of the family the plugin prefers, as the catalogue of the stand-in names it. */
const PREFERRED = `gpt://${FOLDER}/deepseek-v4.1-flash/latest`

const isChat = (request: RecordedRequest) => request.method === "POST" && request.path.endsWith("/chat/completions")
const modelOf = (request: RecordedRequest) => (request.body as { model?: string }).model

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

describe.skipIf(!CAN_RUN)("the model of new sessions under opencode run", () => {
  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("a run that names no model asks the models of the plugin", async () => {
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    // The first run signs in through the browser; whether it already has the model of the plugin in time is
    // decided by milliseconds (see `oauth.test.ts`). The run after it needs no browser, and this is what is checked.
    await runOpenCode(["run", "--standalone", "hi"], box.env(), box.dir)
    const second = await runOpenCode(["run", "--standalone", "hi"], box.env({ FAKE_BROWSER: "never" }), box.dir)

    expect(second.code).toBe(0)
    expect(second.stdout.trim()).toBe("pong")
    // The conversation goes to the model the plugin chose: the model of the family it prefers, from its own provider.
    const asked = studio.requests.filter(isChat).map(modelOf)
    expect(asked.length).toBeGreaterThan(0)
    expect(asked).toContain(PREFERRED)
    for (const model of asked) expect(model).toMatch(new RegExp(`^gpt://${FOLDER}/`))
  }, MINUTE)

  test("a run that names no model asks the model of the newest session of the provider: the choice of the user, not the model the plugin prefers", async () => {
    box.setOptions({ baseURL: studio.baseURL, folderId: FOLDER })
    const GLM = `gpt://${FOLDER}/glm-5.4/latest`
    // The first run signs in through the browser and works with a model the plugin does not prefer.
    await runOpenCode(["run", "--standalone", "-m", `yandex-ai-studio/${GLM}`, "hi"], box.env(), box.dir)
    const second = await runOpenCode(["run", "--standalone", "hi"], box.env({ FAKE_BROWSER: "never" }), box.dir)

    expect(second.code).toBe(0)
    expect(second.stdout.trim()).toBe("pong")
    const asked = studio.requests.filter(isChat).map(modelOf)
    expect(asked.length).toBeGreaterThan(1)
    expect(asked.at(-1)).toBe(GLM)
    for (const model of asked) expect(model).toMatch(new RegExp(`^gpt://${FOLDER}/`))
  }, MINUTE)
})
