/**
 * Resource Manager of Yandex Cloud: the name of the folder the plugin works
 * with, and the name of the cloud the folder is in. Only the window of
 * `/yc-debug` shows them: AI Studio tells the plugin the ids of the folder and
 * of its cloud, but not their names.
 *
 * A name does not change while OpenCode runs, so every resource is asked for
 * once and the answer is kept until the plugin is unloaded. The answers
 * belong to the folder and to the cloud, not to the account that asked for
 * them (the ids are unique), so nothing here is forgotten when the account
 * changes: an account that may see more than the previous one asks again
 * where the previous one was refused.
 *
 * An answer that does not come is not a failure of the plugin. The commonest
 * reason is that the account has no role on the folder or on its cloud, and
 * Resource Manager answers 403: nothing is kept then, the window shows the
 * ids as it did before, and the reason is in the log.
 */
import type { RequestLog } from "./models.js"
import type { ServiceAskOptions, YandexCloud } from "./yandex-cloud.js"

/** The id of the service in the document of endpoint discovery of Yandex Cloud. */
export const RESOURCE_MANAGER = "resource-manager"

/** A folder as Resource Manager describes it: what the window shows of it. */
export interface FolderInfo {
  readonly id: string
  /** The name of the folder: the one the console of Yandex Cloud shows. */
  readonly name: string
  /** The cloud the folder is in. */
  readonly cloudId: string
}

/** A cloud as Resource Manager describes it. */
export interface CloudInfo {
  readonly id: string
  /** The name of the cloud. */
  readonly name: string
}

/** The names of a folder and of its cloud, as far as they came; a name that did not come is absent. */
export interface FolderNames {
  readonly folderName?: string
  readonly cloudName?: string
}

/**
 * The text of a field of an answer, or `undefined` when the field is missing
 * or empty. The REST API writes the names of its fields in camel case
 * (`cloudId`), as its reference does; the snake case (`cloud_id`) is taken
 * as well, the way the API of AI Studio writes the same fields.
 */
function text(body: Record<string, unknown>, ...fields: string[]): string | undefined {
  for (const field of fields) {
    const value = body[field]
    if (typeof value === "string" && value !== "") return value
  }
  return undefined
}

/**
 * The questions the plugin asks Resource Manager. Each resource is asked for
 * once: the answer is kept for the whole life of the plugin. An answer that
 * did not come is not kept, so that the next question asks again, in case the
 * reason is gone by then (a role was granted).
 */
export function createResourceManager(cloud: YandexCloud, log?: RequestLog) {
  const folders = new Map<string, Promise<FolderInfo | undefined>>()
  const clouds = new Map<string, Promise<CloudInfo | undefined>>()

  const once = <T>(kept: Map<string, Promise<T | undefined>>, id: string, load: () => Promise<T | undefined>) => {
    const answer = kept.get(id)
    if (answer !== undefined) return answer
    const asked = load().then((info) => {
      if (info === undefined) kept.delete(id)
      return info
    })
    kept.set(id, asked)
    return asked
  }

  /** Asks Resource Manager about a resource; the answer as an object, or `undefined` when nothing came. */
  async function answer(resource: "folder" | "cloud", id: string, opts: ServiceAskOptions): Promise<Record<string, unknown> | undefined> {
    const body = await cloud.get(RESOURCE_MANAGER, `/resource-manager/v1/${resource}s/${encodeURIComponent(id)}`, opts)
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined
  }

  /** Why an answer that came is not used; it is then as good as one that did not. */
  const notUnderstood = (resource: "folder" | "cloud", id: string, body: Record<string, unknown>): undefined => {
    log?.warn(`resource manager gave an answer without the fields of a ${resource}`, { id, fields: Object.keys(body) })
    return undefined
  }

  /** The folder `id`: its name and the cloud it is in; `undefined` when nothing came. */
  const described = {
    async folder(id: string, opts: ServiceAskOptions): Promise<FolderInfo | undefined> {
      return once(folders, id, async () => {
        const body = await answer("folder", id, opts)
        if (body === undefined) return undefined
        const name = text(body, "name")
        const cloudId = text(body, "cloudId", "cloud_id")
        // An answer without them is not an answer about a folder.
        if (name === undefined || cloudId === undefined) return notUnderstood("folder", id, body)
        return { id, name, cloudId }
      })
    },
    /** The cloud `id`: its name; `undefined` when nothing came. */
    async cloud(id: string, opts: ServiceAskOptions): Promise<CloudInfo | undefined> {
      return once(clouds, id, async () => {
        const body = await answer("cloud", id, opts)
        if (body === undefined) return undefined
        const name = text(body, "name")
        if (name === undefined) return notUnderstood("cloud", id, body)
        return { id, name }
      })
    },
  }

  return {
    ...described,
    /**
     * Both names for the window of `/yc-debug`. The cloud is the one the
     * answer about the folder names, or the one the caller knows when that
     * answer did not come (the subscription the folder is taken from names
     * it). Every request of this call shares one limit of `timeoutMs`: the
     * window waits for the names, and never longer than that.
     */
    async names(id: string, opts: ServiceAskOptions & { cloudId?: string; timeoutMs: number }): Promise<FolderNames> {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), opts.timeoutMs)
      const ask = { token: opts.token, signal: controller.signal }
      try {
        const folder = await described.folder(id, ask)
        // The cloud is named by the answer about the folder, or by what the caller knows about the folder.
        const cloudId = folder?.cloudId ?? opts.cloudId
        const cloud = cloudId === undefined ? undefined : await described.cloud(cloudId, ask)
        const names: Record<string, string | undefined> = { folderName: folder?.name, cloudName: cloud?.name }
        return Object.fromEntries(Object.entries(names).filter(([, name]) => name !== undefined))
      } finally {
        clearTimeout(timer)
      }
    },
  }
}
