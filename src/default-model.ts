import { Model, type Plugin, type Provider } from "@opencode/plugin"
import type { Logger } from "./log.ts"

/** A model as the provider lists it: the choice is made by the identifier. */
export interface OfferedModel {
  readonly id: string
}

/**
 * The model the plugin gives to the agents without a model of their own: the
 * model of the family the plugin prefers (`PREFERRED_FAMILY`), else the first
 * model of the list.
 */
export function pickDefaultModel(models: readonly OfferedModel[]): string | undefined {
  const ids = models.map((model) => model.id)
  return ids.find((id) => id.includes(PREFERRED_FAMILY)) ?? ids[0]
}

/** The part of the identifier of the model that names the family the plugin prefers. */
export const PREFERRED_FAMILY = "deepseek-v4.1"

export interface DefaultModel {
  /**
   * Tells what the provider offers, at the end of every round: the choice
   * follows the token and the folder, whose name the identifiers carry.
   */
  offer(models: readonly OfferedModel[]): Promise<void>
  /** The model given to the agents; `undefined` while the provider offers none. */
  current(): string | undefined
}

/**
 * The model of the plugin as the model of new sessions.
 *
 * OpenCode takes the model of a new session from the agent it starts with when
 * the agent has one, and an agent has one only when the config names it
 * (`agent.build.model`). The agents the user sees start without a model, so
 * without the plugin new sessions begin on the first model of the list, which
 * is a model of OpenCode itself. The plugin gives its model to every agent
 * the user can start a session with and that has no model of its own; an
 * agent the config names keeps its model, so the choice of the user wins.
 *
 * Both edits are transforms registered once: OpenCode applies them every time
 * it builds the agents or the models anew, so they follow a change of the
 * config made after the start. The choice itself is remembered here and is
 * applied by `reload` of both domains when it changes.
 *
 * A subagent and a hidden agent (the ones that title and summarise sessions)
 * are left alone: they take the model of the session they serve.
 */
export async function createDefaultModel(ctx: Plugin.Context, providerID: Provider.ID, log: Logger): Promise<DefaultModel> {
  let model: string | undefined
  await ctx.agent.transform((editor) => {
    if (model === undefined) return
    for (const agent of editor.list()) {
      if (agent.mode === "subagent" || agent.hidden || agent.model !== undefined) continue
      editor.update(agent.id, (agent) => {
        agent.model = { providerID, id: Model.ID.make(model!) }
      })
    }
  })
  await ctx.model.transform((editor) => {
    // The default of the server (`opencode run` without `-m`) is set only where nothing set it
    // before in this rebuild: a value another transform set is kept.
    if (model !== undefined && editor.default.get() === undefined) editor.default.set(providerID, Model.ID.make(model))
  })
  return {
    async offer(models) {
      const next = pickDefaultModel(models)
      if (next === model) return
      if (next === undefined) log.info("the default model is taken back: the provider offers no models")
      else log.info(model === undefined ? "the default model is given to the agents" : "the default model follows the models of the provider", { model: next })
      model = next
      await ctx.agent.reload()
      await ctx.model.reload()
    },
    current: () => model,
  }
}
