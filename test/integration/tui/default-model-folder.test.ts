/**
 * The model of new sessions after a switch of the folder in the real
 * `opencode` interface. The interface keeps the model the user chose last —
 * in the memory of its process and in its list of recent models — by the
 * identifier, and the identifiers carry the folder. After the switch the kept
 * choice names a model that is not offered any more, and the interface takes
 * the model of the agent. The plugin gives the agents the model of the newest
 * session of the provider — the switch moves that session to the models of
 * the new folder — so a new session begins on the model the user chose, not
 * on the one the plugin prefers.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { CLOUD, FOLDER } from "../opencode-run/helpers.js"
import { CAN_RUN, DEFAULT_MODEL_LABEL, SWITCH_FOLDER_DESCRIPTION, SWITCH_FOLDER_TITLE, TEST_TIMEOUT, chooseModel, fixture, gone, startSession } from "./helpers.js"
import { expectNetworkIsolated } from "../../helpers/isolation.js"

/** The second folder of the account: the fixtures describe one folder, so this one is answered by the test. */
const SECOND = "b1gsecondfolder0000000"
const SECOND_NAME = "second-folder"
/** An account with two subscriptions in two folders of one cloud. */
const TWO_FOLDERS = {
  subscriptions: [
    { id: "assfixturesubscription", folder_id: FOLDER, cloud_id: CLOUD },
    { id: "sub-second", folder_id: SECOND, cloud_id: CLOUD },
  ],
}
/** The account of the fixtures: one subscription in one folder. */
const ONE_FOLDER = { subscriptions: [TWO_FOLDERS.subscriptions[0]!] }
/** The answer of the fake Resource Manager about the second folder. */
const secondFolder = {
  [`/resource-manager/v1/folders/${SECOND}`]: () => Response.json({ id: SECOND, name: SECOND_NAME, cloud_id: CLOUD, status: "ACTIVE" }),
}

/** A model the user chooses in a session: GLM 5.4 as the prompt names it, with its provider. */
const GLM = "GLM 5.4 Yandex AI Studio"
/** The models of the chat requests of the fake AI Studio, in order. */
const askedModels = (fx: ReturnType<typeof fixture>) =>
  fx.studio.requests
    .filter((request) => request.method === "POST" && request.path.endsWith("/chat/completions"))
    .map((request) => (request.body as { model?: string }).model)
/** Sends a message and resolves with the model the chat request of that message asked for. */
async function askedWith(fx: ReturnType<typeof fixture>, screen: Awaited<ReturnType<ReturnType<typeof fixture>["openTui"]>>, text: string): Promise<string | undefined> {
  const before = askedModels(fx).length
  await startSession(screen, text)
  const limit = Date.now() + 120_000
  while (askedModels(fx).length === before && Date.now() < limit) await Bun.sleep(100)
  return askedModels(fx).at(-1)
}

describe.skipIf(!CAN_RUN)("the model of new sessions after a switch of the folder in the TUI", () => {
  const fx = fixture()
  beforeEach(fx.prepare, TEST_TIMEOUT)
  afterEach(fx.close, TEST_TIMEOUT)

  test("the tests run without access to the network", () => {
    expectNetworkIsolated()
  })

  test("after the switch a new session begins on the model the user chose in the session before, not on the one the plugin prefers", async () => {
    // The sign-in finds one folder; the command asks for the subscriptions again and gets two.
    const screen = await fx.openTui(undefined, { folderId: null }, {}, {}, {
      ...secondFolder,
      "/v1/subscriptions": (() => {
        let asked = 0
        return () => Response.json(asked++ === 0 ? ONE_FOLDER : TWO_FOLDERS)
      })(),
    })
    await screen.waitFor("YC[", 120_000)
    // Before any session the model of new sessions is the one the plugin prefers.
    await screen.waitFor(`Build · ${DEFAULT_MODEL_LABEL}`, 60_000)

    // The user chooses another model in a session and works with it.
    await startSession(screen)
    await screen.waitFor("pong", 120_000)
    await chooseModel(screen, "glm", GLM)
    expect(await askedWith(fx, screen, "once more")).toBe(`gpt://${FOLDER}/glm-5.4/latest`)

    // A new session from this one: the interface carries the model of the session over to the home screen.
    screen.write("/new")
    await screen.waitFor("New session", 30_000)
    await Bun.sleep(300)
    screen.write("\r")
    await screen.waitFor("ctrl+p commands", 60_000)
    await screen.waitFor(`Build · ${GLM}`, 60_000)

    // The folder is switched from the home screen: the session before is moved to the models of the new folder. The
    // window closes when the round of the new folder is over and the lists of the interface name the folder, so
    // from the report on, a session starts on a model that is offered.
    await screen.runCommand("/yc-switch-folder", SWITCH_FOLDER_DESCRIPTION)
    await screen.waitFor(SWITCH_FOLDER_TITLE, 60_000)
    await screen.waitFor("(current)", 60_000)
    await screen.waitFor(SECOND_NAME, 30_000)
    screen.write("\x1b[B")
    await Bun.sleep(300)
    screen.write("\r")
    await screen.waitFor("Yandex AI Studio now works with the folder", 60_000)
    await gone(screen, SWITCH_FOLDER_TITLE, 30_000)

    // The home screen the user is on names the model the user chose — in the new folder — and not a model of
    // another provider: the choice the interface kept names a model of the folder before, and the model of the
    // agent decides.
    await screen.waitFor(`Build · ${GLM}`, 60_000)

    // And the new session asks that model, of the new folder.
    expect(await askedWith(fx, screen, "again")).toBe(`gpt://${SECOND}/glm-5.4/latest`)
  }, TEST_TIMEOUT)
})
