import { Model, type Plugin, type Provider } from "@opencode/plugin"
import type { Logger } from "./log.ts"

/** A model as the provider lists it: the choice is made by the identifier. */
export interface OfferedModel {
  readonly id: string
}

/** The part of the identifier of the model that names the family the plugin prefers. */
export const PREFERRED_FAMILY = "deepseek-v4.1"

/** Where the model given to the agents comes from. */
export type DefaultModelSource = "newest session" | "preferred"

/** The model given to the agents and where it comes from. */
export interface DefaultChoice {
  readonly model: string
  readonly source: DefaultModelSource
}

/**
 * The model the plugin gives to the agents without a model of their own.
 *
 * The choice of the user comes first: the model of the newest session of the
 * provider (`chosen`), when the provider offers it. The interface of OpenCode
 * keeps the model the user chose last by its identifier, and the identifiers
 * carry the folder (`gpt://<folder>/<model>`): after the folder changes, the
 * kept choice names a model that is not offered any more, and the interface
 * takes the model of the agent. The sessions are moved to the models of the new
 * folder (`moveSessions`), so the model of the newest session is the one the
 * user chose, in the new folder. The default of the server follows the last
 * session the same way.
 *
 * Without such a session — before the first one, or when its model is not
 * offered — the model is the one of the family the plugin prefers
 * (`PREFERRED_FAMILY`), else the first model of the list.
 */
export function pickDefaultModel(models: readonly OfferedModel[], chosen?: string): DefaultChoice | undefined {
  const ids = models.map((model) => model.id)
  if (chosen !== undefined && ids.includes(chosen)) return { model: chosen, source: "newest session" }
  const preferred = ids.find((id) => id.includes(PREFERRED_FAMILY)) ?? ids[0]
  return preferred === undefined ? undefined : { model: preferred, source: "preferred" }
}

/**
 * The model of the newest unarchived top-level session of the provider, or
 * `undefined` when there is none. The sessions are listed newest first, by
 * pages, until the first one of the provider. A subagent takes the model of the
 * session it serves and is no choice of the user, so only top-level sessions
 * count. When the sessions cannot be listed, the choice is made without them:
 * the model of new sessions is given all the same.
 */
export async function newestSessionModel(ctx: Plugin.Context, providerID: Provider.ID, log: Logger): Promise<string | undefined> {
  try {
    let cursor: string | undefined
    do {
      const page = await ctx.session.list(cursor === undefined ? { order: "desc", parentID: null, archived: false } : ({ cursor } as never))
      const newest = page.data.find((session) => session.model?.providerID === providerID)
      if (newest?.model !== undefined) return newest.model.id
      cursor = page.cursor.next ?? undefined
    } while (cursor !== undefined)
  } catch (err) {
    log.warn("the sessions were not listed; the model of new sessions is chosen without the choice of the user", { error: (err as Error).message })
  }
  return undefined
}

/** What the plugin is told about giving a model to new sessions. */
export interface DefaultModelOptions {
  /**
   * Whether the plugin gives a model to new sessions at all: the option
   * `defaultModel`, on by default. With `false` the plugin touches nothing
   * — no agent, not the default of the server — and does not list the
   * sessions: a new session begins on the model OpenCode chooses by itself.
   */
  readonly enabled?: boolean
}

export interface DefaultModel {
  /**
   * Tells what the provider offers, at the end of every round: the choice
   * follows the token and the folder, whose name the identifiers carry, and
   * the model of the newest session of the provider. Does nothing while the
   * plugin gives no model to new sessions (`enabled: false`).
   */
  offer(models: readonly OfferedModel[]): Promise<void>
  /** The model given to the agents; `undefined` while the provider offers none, and always while the plugin gives none. */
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
 * Which model it is, is decided by `pickDefaultModel`: the one of the newest
 * session of the provider, else the one the plugin prefers.
 *
 * Both edits are transforms registered once: OpenCode applies them every time
 * it builds the agents or the models anew, so they follow a change of the
 * config made after the start. The choice itself is remembered here and is
 * applied by `reload` of both domains when it changes.
 *
 * A subagent and a hidden agent (the ones that title and summarise sessions)
 * are left alone: they take the model of the session they serve.
 *
 * With the option `defaultModel` off (`enabled: false`) no transform is
 * registered at all: the agents keep what the config gives them, the default
 * of the server is not set, and the sessions are not listed.
 */
export async function createDefaultModel(
  ctx: Plugin.Context,
  providerID: Provider.ID,
  log: Logger,
  options: DefaultModelOptions = {},
): Promise<DefaultModel> {
  if (options.enabled === false) return { offer: async () => {}, current: () => undefined }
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
      const next = pickDefaultModel(models, await newestSessionModel(ctx, providerID, log))
      if (next?.model === model) return
      if (next === undefined) log.info("the default model is taken back: the provider offers no models")
      else {
        log.info(model === undefined ? "the default model is given to the agents" : "the default model follows the models of the provider", {
          model: next.model,
          source: next.source,
        })
      }
      model = next?.model
      await ctx.agent.reload()
      await ctx.model.reload()
    },
    current: () => model,
  }
}
