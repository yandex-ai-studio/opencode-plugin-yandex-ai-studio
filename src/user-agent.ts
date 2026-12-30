/**
 * The `User-Agent` of every request to Yandex AI Studio — the requests OpenCode
 * makes to the models and the requests of the plugin to the API (the catalog of
 * the models, the quota): the `User-Agent` of OpenCode with the name and the
 * version of the plugin in brackets:
 *
 *   opencode/<channel>/<version>/<name> (opencode-yandex-ai-studio/<version>)
 *
 * The requests of the plugin to other servers (the servers of the sign-in, the
 * API of Yandex Cloud) go without it: they are not requests to AI Studio.
 */
import pkg from "../package.json" with { type: "json" }

/** What OpenCode tells the plugin about itself: the `app` of the context. */
export type AppInfo = { readonly name: string; readonly version: string; readonly channel: string }

/** The version of this copy of the plugin, as its `package.json` names it: the `User-Agent` and the window of `/yc-debug` (`Version`) name it. */
export const PLUGIN_VERSION: string = pkg.version

/** The name and the version of the plugin as the `User-Agent` shows them. */
export const PLUGIN = `${pkg.name}/${PLUGIN_VERSION}`

/**
 * The `User-Agent` OpenCode sends with a request to a model. It is the formula
 * of OpenCode itself (`App.useragent` in `packages/core/src/app.ts`), so the
 * requests of the plugin look to the API like the requests of OpenCode.
 */
export function openCodeUserAgent(app: AppInfo): string {
  return `opencode/${app.channel}/${app.version}/${app.name}`
}

/**
 * The `User-Agent` of a request to AI Studio: the one the request already has
 * (OpenCode puts its own on a request to a model) or, when there is none, the
 * one built from what OpenCode told about itself — and the plugin in brackets.
 * A value that already names the plugin is returned as is.
 */
export function pluginUserAgent(app: AppInfo, original?: string | null): string {
  if (original?.endsWith(`(${PLUGIN})`)) return original
  return `${original || openCodeUserAgent(app)} (${PLUGIN})`
}
