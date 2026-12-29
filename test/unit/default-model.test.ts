/**
 * The model of new sessions (`src/default-model.ts`): the model the plugin
 * gives to the agents without a model of their own, and the default of the
 * server, with the context of the tests standing in for OpenCode.
 */
import { describe, expect, test } from "bun:test"
import { Provider } from "@opencode/plugin"
import { createDefaultModel, pickDefaultModel } from "../../src/default-model.js"
import type { Logger } from "../../src/log.js"
import { fakeContext } from "./helpers/fake-context.js"

const PROVIDER = Provider.ID.make("yandex-ai-studio")
const ALICE = "gpt://folder/aliceai-llm-flash/latest"
const DEEPSEEK = "gpt://folder/deepseek-v4.1-flash/latest"
const OURS = { providerID: "yandex-ai-studio", id: DEEPSEEK }

/** A journal that keeps the messages, without a file. */
function journal(): Logger & { readonly messages: string[] } {
  const messages: string[] = []
  const nothing = () => undefined
  return Object.assign(messages, {
    messages,
    info: (message: string) => {
      messages.push(message)
    },
    debug: nothing,
    warn: nothing,
    error: nothing,
  }) as unknown as Logger & { readonly messages: string[] }
}

const agent = (context: ReturnType<typeof fakeContext>, id: string) => context.agents.find((candidate) => candidate.id === id)!

describe("the model of new sessions", () => {
  test("the choice: the model of the family the plugin prefers, else the first of the list, and nothing without models", () => {
    expect(pickDefaultModel([{ id: ALICE }, { id: DEEPSEEK }, { id: "glm-5.4" }])).toBe(DEEPSEEK)
    expect(pickDefaultModel([{ id: ALICE }, { id: "glm-5.4" }])).toBe(ALICE)
    expect(pickDefaultModel([])).toBeUndefined()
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

    await defaults.offer([])
    expect(context.agents.every((candidate) => candidate.model === undefined)).toBe(true)
    expect(context.defaultModel()).toBeUndefined()
    expect(log.messages.at(-1)).toBe("the default model is taken back: the provider offers no models")
  })
})
