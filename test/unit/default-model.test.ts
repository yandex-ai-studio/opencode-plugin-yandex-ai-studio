/**
 * The model of new sessions (`src/default-model.ts`): the model the plugin
 * gives to the agents without a model of their own, and the default of the
 * server, with the context of the tests standing in for OpenCode.
 */
import { describe, expect, test } from "bun:test"
import { Provider } from "@opencode/plugin"
import { createDefaultModel, newestSessionModel, pickDefaultModel } from "../../src/default-model.js"
import type { Logger } from "../../src/log.js"
import { fakeContext, type FakeContext } from "./helpers/fake-context.js"

const PROVIDER = Provider.ID.make("yandex-ai-studio")
const ALICE = "gpt://folder/aliceai-llm-flash/latest"
const DEEPSEEK = "gpt://folder/deepseek-v4.1-flash/latest"
const GLM = "gpt://folder/glm-5.4/latest"
const OURS = { providerID: "yandex-ai-studio", id: DEEPSEEK }
const LIST = [{ id: ALICE }, { id: DEEPSEEK }, { id: GLM }]

/** A journal that keeps the messages and their fields, without a file. */
function journal(): Logger & { readonly messages: string[]; readonly fields: Record<string, unknown>[] } {
  const messages: string[] = []
  const fields: Record<string, unknown>[] = []
  const nothing = () => undefined
  return Object.assign(messages, {
    messages,
    fields,
    info: (message: string, field?: Record<string, unknown>) => {
      messages.push(message)
      fields.push(field ?? {})
    },
    debug: nothing,
    warn: (message: string, field?: Record<string, unknown>) => {
      messages.push(message)
      fields.push(field ?? {})
    },
    error: nothing,
  }) as unknown as Logger & { readonly messages: string[]; readonly fields: Record<string, unknown>[] }
}

const agent = (context: FakeContext, id: string) => context.agents.find((candidate) => candidate.id === id)!

describe("the model of new sessions", () => {
  test("the choice: the model of the newest session of the provider when it is offered, else the family the plugin prefers, else the first of the list, and nothing without models", () => {
    // The choice of the user wins over the family the plugin prefers.
    expect(pickDefaultModel(LIST, GLM)).toEqual({ model: GLM, source: "newest session" })
    // A model the provider does not offer is no choice: the family the plugin prefers, else the first of the list.
    expect(pickDefaultModel(LIST, "gpt://folder/qwen3.6-35b-a3b/latest")).toEqual({ model: DEEPSEEK, source: "preferred" })
    expect(pickDefaultModel([{ id: ALICE }, { id: GLM }], "gpt://folder/qwen3.6-35b-a3b/latest")).toEqual({ model: ALICE, source: "preferred" })
    expect(pickDefaultModel([{ id: ALICE }, { id: GLM }])).toEqual({ model: ALICE, source: "preferred" })
    expect(pickDefaultModel([])).toBeUndefined()
    expect(pickDefaultModel([], GLM)).toBeUndefined()
  })

  test("the newest session of the provider: the newest one wins, listed by pages until the first one of the provider", async () => {
    const context = fakeContext({})
    context.pages.size = 2
    // The order is the one of the host: the newest first.
    context.sessions.push(
      { id: "ses-new", model: { providerID: "yandex-ai-studio", id: GLM } },
      { id: "ses-opencode", model: { providerID: "opencode", id: "big-pickle" } },
      { id: "ses-none" },
      { id: "ses-theirs", model: { providerID: "another-studio", id: GLM } },
      { id: "ses-old", model: { providerID: "yandex-ai-studio", id: DEEPSEEK } },
    )
    expect(await newestSessionModel(context.ctx(), PROVIDER, journal())).toBe(GLM)

    // Only sessions of the provider: the newest one is behind the other sessions, on the later pages.
    context.sessions.splice(0, context.sessions.length, { id: "ses-opencode", model: { providerID: "opencode", id: "big-pickle" } }, { id: "ses-none" }, { id: "ses-ours", model: { providerID: "yandex-ai-studio", id: ALICE } })
    expect(await newestSessionModel(context.ctx(), PROVIDER, journal())).toBe(ALICE)

    // A subagent's session takes the model of the session it serves, and an archived session is not a choice.
    context.sessions.splice(0, context.sessions.length, { id: "ses-child", parentID: "ses-parent", model: { providerID: "yandex-ai-studio", id: DEEPSEEK } }, { id: "ses-archived", archived: true, model: { providerID: "yandex-ai-studio", id: DEEPSEEK } })
    expect(await newestSessionModel(context.ctx(), PROVIDER, journal())).toBeUndefined()
    context.sessions.push({ id: "ses-parent", model: { providerID: "yandex-ai-studio", id: GLM } })
    expect(await newestSessionModel(context.ctx(), PROVIDER, journal())).toBe(GLM)
  })

  test("the sessions are asked for newest first, top-level and not archived, as the host filters them", async () => {
    const context = fakeContext({})
    const asked: unknown[] = []
    const list = context.ctx().session.list
    context.ctx().session.list = (async (input?: unknown) => {
      asked.push(input)
      return list(input as never)
    }) as typeof list
    await newestSessionModel(context.ctx(), PROVIDER, journal())
    expect(asked).toEqual([{ order: "desc", parentID: null, archived: false }])
  })

  test("when the sessions cannot be listed, the choice is made without them and the failure is warned about", async () => {
    const context = fakeContext({})
    const list = context.ctx().session.list
    context.ctx().session.list = (async () => {
      throw new Error("SessionNotFoundError")
    }) as typeof list
    const log = journal()
    expect(await newestSessionModel(context.ctx(), PROVIDER, log)).toBeUndefined()
    expect(log.messages).toEqual(["the sessions were not listed; the model of new sessions is chosen without the choice of the user"])
    expect(log.fields[0]).toEqual({ error: "SessionNotFoundError" })
  })

  test("the model goes to the agents the user starts sessions with when they have no model of their own", async () => {
    const context = fakeContext({})
    const log = journal()
    const defaults = await createDefaultModel(context.ctx(), PROVIDER, log)

    // Before the sign-in the provider offers nothing: no agent is touched.
    await defaults.offer([])
    expect(context.agents.every((candidate) => candidate.model === undefined)).toBe(true)
    expect(context.defaultModel()).toBeUndefined()
    expect(defaults.current()).toBeUndefined()

    await defaults.offer([{ id: ALICE }, { id: DEEPSEEK }])
    expect(context.agents.map((candidate) => [candidate.id, candidate.model])).toEqual([
      ["build", OURS],
      ["plan", OURS],
      // A subagent and a hidden agent are left alone: they take the model of the session they serve.
      ["general", undefined],
      ["title", undefined],
    ])
    // The default of the server is the same model.
    expect(context.defaultModel()).toEqual({ providerID: "yandex-ai-studio", modelID: DEEPSEEK })
    expect(defaults.current()).toBe(DEEPSEEK)
    expect(log.messages).toEqual(["the default model is given to the agents"])
    expect(log.fields).toEqual([{ model: DEEPSEEK, source: "preferred" }])

    // The same models again: nothing changes, and nothing is reloaded.
    const reloads = context.agentReloads() + context.modelReloads()
    await defaults.offer([{ id: ALICE }, { id: DEEPSEEK }])
    expect(context.agentReloads() + context.modelReloads()).toBe(reloads)
    expect(log.messages).toHaveLength(1)
  })

  test("an agent with a model of its own keeps it, as the config names it", async () => {
    const context = fakeContext({})
    context.setAgentModel("plan", { providerID: "opencode", id: "big-pickle" })
    const defaults = await createDefaultModel(context.ctx(), PROVIDER, journal())
    await defaults.offer([{ id: DEEPSEEK }])
    expect(agent(context, "plan").model).toEqual({ providerID: "opencode", id: "big-pickle" })
    expect(agent(context, "build").model).toEqual(OURS)
  })

  test("the choice follows the models: a changed list moves the agents, an empty one takes the model back", async () => {
    const context = fakeContext({})
    const log = journal()
    const defaults = await createDefaultModel(context.ctx(), PROVIDER, log)

    await defaults.offer([{ id: DEEPSEEK }])
    // The folder changed: the identifiers carry its name, and so does the model of the agents.
    await defaults.offer([{ id: ALICE }])
    expect(agent(context, "build").model).toEqual({ providerID: "yandex-ai-studio", id: ALICE })
    expect(context.defaultModel()).toEqual({ providerID: "yandex-ai-studio", modelID: ALICE })
    expect(log.messages.at(-1)).toBe("the default model follows the models of the provider")
    expect(log.fields.at(-1)).toEqual({ model: ALICE, source: "preferred" })

    await defaults.offer([])
    expect(context.agents.every((candidate) => candidate.model === undefined)).toBe(true)
    expect(context.defaultModel()).toBeUndefined()
    expect(log.messages.at(-1)).toBe("the default model is taken back: the provider offers no models")
  })

  test("the choice follows the newest session of the provider: after the folder changed, the agents get the model the session was moved to", async () => {
    const context = fakeContext({})
    const log = journal()
    const defaults = await createDefaultModel(context.ctx(), PROVIDER, log)

    // The user chose GLM in the session, in the first folder; the agents still have the preferred model.
    context.sessions.push({ id: "ses", model: { providerID: "yandex-ai-studio", id: GLM } })
    await defaults.offer(LIST)
    expect(agent(context, "build").model).toEqual({ providerID: "yandex-ai-studio", id: GLM })
    expect(context.defaultModel()).toEqual({ providerID: "yandex-ai-studio", modelID: GLM })
    expect(log.messages).toEqual(["the default model is given to the agents"])
    expect(log.fields).toEqual([{ model: GLM, source: "newest session" }])

    // The folder changed and the session was moved to the model with the same name in the new folder.
    const MOVED = "gpt://folder-two/glm-5.4/latest"
    context.sessions[0]!.model = { providerID: "yandex-ai-studio", id: MOVED }
    await defaults.offer([{ id: "gpt://folder-two/aliceai-llm-flash/latest" }, { id: "gpt://folder-two/deepseek-v4.1-flash/latest" }, { id: MOVED }])
    expect(agent(context, "build").model).toEqual({ providerID: "yandex-ai-studio", id: MOVED })
    expect(defaults.current()).toBe(MOVED)
    expect(log.messages.at(-1)).toBe("the default model follows the models of the provider")
    expect(log.fields.at(-1)).toEqual({ model: MOVED, source: "newest session" })

    // The same list and the same session again: nothing is reloaded.
    const reloads = context.agentReloads() + context.modelReloads()
    await defaults.offer([{ id: "gpt://folder-two/aliceai-llm-flash/latest" }, { id: "gpt://folder-two/deepseek-v4.1-flash/latest" }, { id: MOVED }])
    expect(context.agentReloads() + context.modelReloads()).toBe(reloads)
  })

  test("with the option defaultModel off the plugin gives no model at all: no agent is touched, the sessions are not listed, nothing is said", async () => {
    const context = fakeContext({})
    const log = journal()
    // A session the plugin would follow, and models it would give.
    context.sessions.push({ id: "ses", model: { providerID: "yandex-ai-studio", id: GLM } })
    const asked: unknown[] = []
    const list = context.ctx().session.list
    context.ctx().session.list = (async (input?: unknown) => {
      asked.push(input)
      return list(input as never)
    }) as typeof list
    const defaults = await createDefaultModel(context.ctx(), PROVIDER, log, { enabled: false })

    await defaults.offer(LIST)
    // The agents keep what they had — nothing — and the default of the server is not set.
    expect(context.agents.every((candidate) => candidate.model === undefined)).toBe(true)
    expect(context.defaultModel()).toBeUndefined()
    expect(defaults.current()).toBeUndefined()
    // The sessions were not listed, nothing was reloaded and nothing was written to the journal.
    expect(asked).toEqual([])
    expect(context.agentReloads() + context.modelReloads()).toBe(0)
    expect(log.messages).toEqual([])
  })

  test("the option on is the default: with no option the model is given", async () => {
    const context = fakeContext({})
    const defaults = await createDefaultModel(context.ctx(), PROVIDER, journal())
    await defaults.offer([{ id: DEEPSEEK }])
    expect(agent(context, "build").model).toEqual(OURS)
    expect(defaults.current()).toBe(DEEPSEEK)
  })
})
