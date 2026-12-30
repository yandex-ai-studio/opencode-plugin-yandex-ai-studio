/**
 * What OpenCode knows about a newer version of the plugin, and what the
 * plugin makes of it for the interface part (the hint on the home screen
 * and the command `/yc-update`).
 *
 * OpenCode checks the packages of the plugins by itself (`PluginUpdate` of
 * OpenCode): at every activation of the plugins — the start of the server,
 * a reload — and then once in 24 hours, it asks npm whether the version it
 * runs is the latest, and marks the plugin in its list of the plugins:
 * `source: { type: "package", target, version, outdated: true }`. A package
 * installed as `name@latest` is updated by OpenCode on its own; one
 * installed by its bare name is only marked, and its user updates it.
 *
 * The plugin asks npm nothing: it finds itself by its id in the list of the
 * server (`ctx.plugin.list()`), the same list the dialog `/plugins` of
 * OpenCode shows, so the settings of npm of the user (the registry, the
 * proxy, `.npmrc`) are honoured as OpenCode honours them, and the plugin
 * needs no comparison of versions of its own.
 *
 * The check runs after the `setup()` of the plugin, and its result changes
 * the list — which OpenCode announces with the event `plugin.updated` on
 * its bus. The plugin subscribes to it (`src/index.ts`) and reads the list
 * anew: the first event of a copy comes before the result of the check, the
 * next one with it.
 */
import type { Plugin } from "@opencode/plugin"
import pkg from "../package.json" with { type: "json" }
import type { PluginUpdate } from "./rpc.js"

/** The version of this copy of the plugin, as its `package.json` names it. */
export const PLUGIN_VERSION: string = pkg.version

/**
 * The id of the plugin in OpenCode: the one it is defined with, and the one
 * it is found by in the list of the plugins of the server.
 */
export const PLUGIN_ID = "yandex-ai-studio"

/**
 * One plugin in the list of the plugins of the server of OpenCode, as the
 * plugin reads it (`ctx.plugin.list()`). The type is taken from the context
 * of the plugin, so it follows the version of OpenCode the plugin runs on.
 */
export type ListedPlugin = Awaited<ReturnType<Plugin.Context["plugin"]["list"]>>["data"][number]

/** The entry of the plugin `id` in the list; `undefined` when OpenCode does not list it. */
export function listedAs(list: readonly ListedPlugin[] | undefined, id: string): ListedPlugin | undefined {
  return list?.find((entry) => entry.id === id)
}

/**
 * What the plugin tells about its own version from its entry in the list.
 * With the option `updateCheck` off the entry is not looked at: the plugin
 * tells nothing about a newer version, and the command `/yc-update` has
 * nothing to do.
 */
export function updateOf(entry: ListedPlugin | undefined, options: { readonly updateCheck: boolean }): PluginUpdate {
  if (!options.updateCheck) return { state: "disabled" }
  if (entry === undefined) return { state: "unknown" }
  const source = entry.source
  if (source.type === "local") return { state: "local", path: source.path }
  // A built-in plugin or one given by an SDK is not this plugin: OpenCode lists it under another id.
  if (source.type !== "package") return { state: "unknown" }
  const installed = { ...(source.version !== undefined ? { version: source.version } : {}), target: source.target }
  if (source.updating === true) return { state: "updating", ...installed }
  if (source.outdated === true) return { state: "available", ...installed }
  return { state: "current", ...installed }
}
