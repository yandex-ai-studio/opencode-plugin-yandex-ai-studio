import { Model, Plugin, Provider } from "@opencode/plugin"
import {
  ANALYTICS_BUS_TYPES,
  ANALYTICS_COUNTERS_KEY,
  ANALYTICS_EVENTS,
  ANALYTICS_PATH,
  analyticsClient,
  analyticsCounterDirectory,
  analyticsCounterId,
  createQueue,
  createTracker,
  pruneAnalyticsCounters,
  sendAnalytics,
  type AnalyticsCounters,
  type AnalyticsEvent,
  type AnalyticsType,
  type PluginError,
  type QueueStats,
  type SendOutcome,
} from "./analytics.js"
import { pluginCommands } from "./commands.js"
import { createDefaultModel } from "./default-model.js"
import { createLogger, type Logger } from "./log.js"
import { fetchCodexModels, fetchCodexUsage, fetchSubscriptions, ApiHttpError, type CodexCatalogModel, type CodexUsage, type UserSubscription } from "./models.js"
import { providerIdOf, subscriptionsUrl, type AnalyticsRecord, type AnalyticsReport, type ChoiceTaken, type FolderList, type PluginUpdate, type Report, type UsageRefresh, type UsageSnapshot, withoutEmpty, YandexAuth } from "./rpc.js"
import { pluginUserAgent, PLUGIN_VERSION } from "./user-agent.js"
import { listedAs, type ListedPlugin, PLUGIN_ID, updateOf } from "./plugin-update.js"
import { nextStage, readSignInStage, sameSignInStage, waitedFor, withoutTime, type FolderChoice, type SignInStage, type SignInStep } from "./signin-stage.js"
import {
  DEFAULT_INTERACTIVE_TIMEOUT_MS,
  DEFAULT_REFRESH_INTERVAL_MS,
  DEFAULT_SAFETY_MS,
  DEFAULT_TOKEN_TTL_MS,
  redact,
  SignInStoppedError,
  TokenManager,
  type SignInState,
  type TokenState,
} from "./token.js"
import { loadOrCreateDpopKey, resolveOAuthEndpoints } from "./oauth.js"
import { createResourceManager } from "./resource-manager.js"
import { TokenSourceError, type TokenSource, type TokenSourceDetails } from "./token-source.js"
import { createYandexCloud, DEFAULT_YANDEX_CLOUD_ENDPOINT } from "./yandex-cloud.js"
import { createOAuthTokenSource, dpopKeyFile, type OAuthSaved, openInBrowser, unusableOAuthSource } from "./token-oauth.js"

/**
 * Plugin options (object form in opencode.jsonc `plugins` array).
 */
export interface Options {
  /** Base URL of the OpenAI-compatible API. */
  baseURL?: string
  /** Provider id and display name inside OpenCode. */
  providerID?: string
  providerName?: string
  /** Yandex Cloud folder id; sent as `OpenAI-Project` header (required for user IAM tokens). */
  folderId?: string
  /**
   * Whether the plugin reads the catalog of the models of AI Studio
   * (`GET {baseURL}/models-codex`; default: `true`). With `false` the catalog
   * is not read, and the `models` option is the list of the models as it is.
   */
  modelsCatalog?: boolean
  /** How long a fetched model list stays valid. */
  modelsCacheMs?: number
  /**
   * Whether the plugin reads the quota of the subscription
   * (`GET {baseURL}/api/codex/usage`; default: `true`). With `false` there is
   * no indicator, no numbers in the window of `/yc-usage` and no quota in the
   * list of the folders.
   */
  quota?: boolean
  /**
   * Whether the plugin gives its model to new sessions (default: `true`):
   * to the agents without a model of their own, and as the default of the
   * server, which `opencode run` without `-m` takes. With `false` neither is
   * touched, and a new session begins on the model OpenCode chooses by
   * itself — the first model of the list, a model of OpenCode — unless the
   * config names one (`model`, `agent.<id>.model`) or the run is given `-m`.
   * The sessions still follow the folder.
   */
  defaultModel?: boolean
  /**
   * Entry point of the API of Yandex Cloud (default `https://api.cloud.yandex.net`).
   * The plugin reads `{endpoint}/endpoints` to find the address of a service
   * (today: Resource Manager, for the names of the folder and of its cloud in
   * the `/yc-debug` window). `null` switches these requests off.
   */
  yandexCloudEndpoint?: string | null
  /** Model ids exposed by the provider on top of the catalog. */
  models?: (string | { id: string; name?: string; context?: number })[]
  /** Refresh tick; the token is refreshed only when close to expiry. */
  refreshIntervalMs?: number
  interactiveTimeoutMs?: number
  tokenTtlMs?: number
  safetyMs?: number
  /**
   * Whether the plugin asks for a sign-in by itself again after an attempt
   * failed without a token (default: `true`): a periodic check or an answer
   * 401 may open the browser again. With `false` only the `/yc-auth` command
   * or a new start of OpenCode starts a new attempt.
   */
  autologin?: boolean
  /**
   * Address of the sign-in server. Without it the real server is used;
   * tests and the demonstration copy name a fake one.
   */
  oauthBaseURL?: string
  /** Address of the API of IAM. Without it the real one is used. */
  iamBaseURL?: string
  /**
   * Port of the listener that waits for the browser after the OAuth sign-in
   * (default `1455`, the only port the real sign-in server returns to). `0`
   * asks the system for a free port: for a fake sign-in server, when several
   * tests or copies run at a time.
   */
  oauthCallbackPort?: number
  /**
   * Whether the plugin sends analytics to Yandex AI Studio about the turns
   * on its models (default: `true`). What is sent is in `ANALYTICS.md`; with
   * `false` nothing is sent and nothing is collected.
   */
  analytics?: boolean
  /**
   * Whether the plugin tells about a newer version of itself in npm — the
   * hint on the home screen and the command `/yc-update` — from the check
   * for updates OpenCode makes by itself (default: `true`). With `false`
   * neither is shown; the check of OpenCode itself is not its to switch off.
   */
  updateCheck?: boolean
}

const DEFAULT_BASE_URL = "https://apps.ai.api.cloud.yandex.net/v1"
const DEFAULT_MODELS_CACHE_MS = 10 * 60 * 1000
/** How long setup() may wait for the first model listing (see kickRefresh). */
const FIRST_LISTING_WAIT_MS = 5_000
/** The account of the token names no folder: the sign-in cannot be completed with it. */
const NO_FOLDER = "The account has no subscription with a folder: the models will not load without one"
const NO_FOLDER_ADVICE = "Set folderId in the plugin options, or sign in with another account (the /yc-auth command)."
/** Why there is no model of new sessions when the plugin gives none on purpose: the option `defaultModel` is off. */
const DEFAULT_MODEL_OFF = "the model of new sessions is switched off: the option defaultModel of the plugin is false"

const STORAGE_KEY = "iam-token"
/**
 * The marks that the windows of OpenCode leave each other, in ms. A window
 * takes a mark into account only when it was running at the time: one that
 * started later (a new start of OpenCode) signs in by itself again.
 */
const SIGN_OUT_KEY = "signed-out"
/**
 * The last attempt that ended without a token: when, whether its browser
 * was open, whether the user stopped it, how many browser sign-ins in a
 * row ended without a sign-in up to it (the limit is shared by every
 * window of OpenCode), and whether it ended at the step of the account
 * (`step`). The record keeps the process that made it: a new start of
 * OpenCode begins the count again.
 */
const FAILED_SIGN_IN_KEY = "failed-sign-in"
/**
 * The stage of the window of the sign-in (see `src/signin-stage.ts`): the
 * window is the same in every window of OpenCode because every copy of the
 * plugin keeps the stage here.
 */
const SIGN_IN_WINDOW_KEY = "sign-in-window"
/**
 * The folder the user chose in the window of the sign-in (see
 * `chooseAmong`): when, and which. The copy whose sign-in waits for the
 * choice reads it from here, whatever window of OpenCode the choice was
 * made in and whatever copy of the plugin was asked.
 */
const FOLDER_CHOICE_KEY = "folder-choice"
/**
 * How often the copy whose sign-in waits for the choice of a folder looks
 * into the storage, in ms. The event of the contract tells a copy of the
 * same server of OpenCode at once; the look is for a choice made in
 * another server of OpenCode, whose event does not travel this far.
 */
const CHOICE_WATCH_MS = 500
type Mark = { at: number }
type FailedSignInMark = Mark & { browser: boolean; cancelled?: boolean; browserSignIns?: number; step?: "account"; pid?: number }

/**
 * The name of every option the plugin reads. The window of `/yc-debug` uses
 * the list to tell the keys that are set in the config but are not read by
 * this version: a misspelt name, or an option that was removed. The type
 * check fails to compile when an option is added to `Options` without
 * being named here, or is named here without being an option.
 */
export const OPTION_NAMES = [
  "baseURL",
  "providerID",
  "providerName",
  "folderId",
  "modelsCatalog",
  "modelsCacheMs",
  "quota",
  "defaultModel",
  "yandexCloudEndpoint",
  "models",
  "refreshIntervalMs",
  "interactiveTimeoutMs",
  "tokenTtlMs",
  "safetyMs",
  "autologin",
  "oauthBaseURL",
  "iamBaseURL",
  "oauthCallbackPort",
  "analytics",
  "updateCheck",
] as const satisfies readonly (keyof Options)[]
type EveryOptionIsNamed = Exclude<keyof Options, (typeof OPTION_NAMES)[number]> extends never ? true : never
const everyOptionIsNamed: EveryOptionIsNamed = true
void everyOptionIsNamed
/**
 * The model list of the previous run. A plugin reload does not wait for
 * `setup()`, and the API has not answered yet when the new instance registers
 * the provider: without the saved list the provider stays without models for
 * that time and the next step of a session fails with "Model unavailable".
 */
const INVENTORY_KEY = "model-inventory"
/** How long the saved list is used at startup. */
const INVENTORY_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** A model of the provider: `Model.Info` with a plain display name. */
type InventoryModel = Omit<ReturnType<typeof Model.Info.default>, "name"> & { name: string }

/** The saved list: what it was built for and when. */
interface InventoryRecord {
  baseURL: string
  providerID: string
  folderId: string
  checkedAt: number
  models: InventoryModel[]
}

/**
 * The saved list for this provider, or undefined when there is none, it is too
 * old or damaged, or it was built for another base URL, provider or folder.
 *
 * Model ids carry the folder, so a list of another folder is of no use. The
 * folder may still be unknown at startup (without the option `folderId`
 * the sign-in finds it): then the list is used and dropped later if the
 * folder turns out to be another one.
 */
async function loadInventory(
  storage: Plugin.Context["storage"],
  expected: { baseURL: string; providerID: string; folderId: string | undefined },
): Promise<InventoryRecord | undefined> {
  const record = (await storage.get(INVENTORY_KEY)) as Partial<InventoryRecord> | undefined
  if (record === undefined || typeof record !== "object") return undefined
  if (record.baseURL !== expected.baseURL || record.providerID !== expected.providerID) return undefined
  if (typeof record.folderId !== "string" || record.folderId === "") return undefined
  if (expected.folderId !== undefined && record.folderId !== expected.folderId) return undefined
  const age = Date.now() - (typeof record.checkedAt === "number" ? record.checkedAt : Number.NaN)
  if (!(age >= 0 && age <= INVENTORY_TTL_MS)) return undefined
  const { models } = record
  if (!Array.isArray(models) || models.length === 0) return undefined
  if (!models.every((model) => typeof model?.id === "string" && model.id !== "")) return undefined
  return record as InventoryRecord
}

/** Saves the list; a failure is reported and leaves the served list alone. */
async function saveInventory(log: Logger, storage: Plugin.Context["storage"], record: InventoryRecord): Promise<void> {
  try {
    await storage.set(INVENTORY_KEY, record as unknown as Parameters<typeof storage.set>[1])
  } catch (err) {
    log.warn("could not save the model list", { error: (err as Error).message })
  }
}

/** The key of the storage of the plugin under which the OAuth sign-in keeps its refresh token. */
const OAUTH_KEY = "oauth-sign-in"

/**
 * The source of tokens, made from the options and the storage of the
 * plugin: the OAuth sign-in. When an option of the sign-in cannot be used, or
 * the key of the sign-in cannot be read, the result is a source that says
 * so on every attempt and asks the user for nothing until it is fixed.
 */
async function oauthSourceFromOptions(
  o: Options,
  storage: Plugin.Context["storage"],
  log: Logger,
  record: (error: PluginError) => void = () => {},
): Promise<TokenSource> {
  const unusable = (error: Error, key: TokenSourceDetails["key"]): TokenSource => {
    log.error("the oauth sign-in cannot work", { error: error.message })
    record({ step: "oauth", code: "unusable", fatal: true })
    return unusableOAuthSource(error, { key })
  }
  let endpoints
  try {
    endpoints = resolveOAuthEndpoints({ issuer: o.oauthBaseURL, iamBaseURL: o.iamBaseURL, callbackPort: o.oauthCallbackPort })
  } catch (err) {
    return unusable(err as Error, "not created yet")
  }
  // The key of the sign-in lives in a file of the data directory of OpenCode; a
  // damaged file is an error and is never replaced (see `loadOrCreateDpopKey`).
  const keyFile = dpopKeyFile()
  try {
    if ((await loadOrCreateDpopKey(keyFile)).created) log.info("oauth sign-in key created", { file: keyFile })
  } catch (err) {
    log.warn("oauth sign-in key is unreadable", { file: keyFile, error: (err as Error).message })
    return unusable(err as Error, "unreadable")
  }
  return createOAuthTokenSource({
    endpoints,
    keyFile,
    interactiveTimeoutMs: o.interactiveTimeoutMs ?? DEFAULT_INTERACTIVE_TIMEOUT_MS,
    // The storage of the plugin, like the token itself; the refresh token never goes elsewhere.
    store: {
      load: async () => await storage.get(OAUTH_KEY) as OAuthSaved | undefined,
      save: async (saved) => {
        await storage.set(OAUTH_KEY, saved as unknown as Parameters<typeof storage.set>[1])
      },
    },
    openBrowser: openInBrowser,
    log,
  })
}

export default Plugin.define({
  id: PLUGIN_ID,
  async setup(ctx) {
    // The messages of the plugin go to its own log file, never to the console
    // (see src/log.ts). It is made first: everything below may need it.
    const log = createLogger()
    log.info("plugin loaded", { level: log.level, version: PLUGIN_VERSION })
    const o = (ctx.options ?? {}) as Options
    // The names only: the values are in the window of `/yc-debug`, and the log must stay short.
    log.debug("options set", { options: Object.keys(o).filter((name) => o[name as keyof Options] !== undefined).sort() })
    // A key of the config that is not an option of this version is ignored;
    // it is said in the log once and shown in the window of `/yc-debug`.
    const unknownOptions = Object.entries(o)
      .filter(([name, value]) => value !== undefined && !OPTION_NAMES.includes(name as never))
      .map(([name]) => name)
      .sort()
    if (unknownOptions.length > 0) log.warn("options this version does not read", { options: unknownOptions.join(", ") })
    // ---- a newer version of the plugin ----
    // OpenCode checks the packages of the plugins by itself and marks the
    // plugin in its list (see `src/plugin-update.ts`). The mark is read each
    // time it is asked for, so the answer of `status` is that of the moment;
    // the event `plugin.updated` of OpenCode makes the plugin read it when it
    // changes. The option switches it all off.
    const updateCheck = o.updateCheck !== false
    const readUpdate = async (): Promise<PluginUpdate> => {
      if (!updateCheck) return { state: "disabled" }
      let list: readonly ListedPlugin[] | undefined
      try {
        list = (await ctx.plugin.list()).data
      } catch (err) {
        // The plugin goes on without the knowledge of a newer version: the next event or the next call asks again.
        log.warn("the list of the plugins of OpenCode did not answer", { error: (err as Error).message })
      }
      return updateOf(listedAs(list, PLUGIN_ID), { updateCheck })
    }
    // A new start of OpenCode begins the count of the browser sign-ins
    // again. The record of the count keeps the process that made it: one of
    // another process belongs to a start that is over.
    const failedSignIn = (await ctx.storage.get(FAILED_SIGN_IN_KEY)) as FailedSignInMark | undefined
    if (failedSignIn !== undefined && failedSignIn.pid !== process.pid) await ctx.storage.remove(FAILED_SIGN_IN_KEY)
    const providerID = Provider.ID.make(providerIdOf(o))
    const baseURL = o.baseURL ?? DEFAULT_BASE_URL
    const refreshIntervalMs = o.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    // Every request to AI Studio goes with the `User-Agent` of OpenCode that names the plugin (`src/user-agent.ts`):
    // the requests of the plugin to the API take it as an option, the requests to the models are changed by the hook
    // of `http.request` below.
    const userAgent = pluginUserAgent(ctx.app)

    // ---- analytics (ANALYTICS.md) ----
    // What the plugin sends about the turns on its models: the events are
    // made by the tracker (`src/analytics.ts`) and kept by the queue until
    // there is a token and a folder to send them with.
    // The events go to the host of the models — the same token and the same folder — so the address has no option of its own: `baseURL` is the one.
    const analyticsEndpoint = o.analytics === false ? undefined : `${baseURL.replace(/\/+$/, "")}${ANALYTICS_PATH}`
    /**
     * The names of the servers of MCP as they are configured now. A tool of
     * an MCP server is named with the namespace of the server, like a tool of
     * a plugin (`opencode_session_rename`, `automation_create`), and only
     * the list of the servers tells them apart. The list is read at the
     * start and at the beginning of every turn.
     */
    let mcpServers: ReadonlySet<string> | undefined
    const readMcpServers = () =>
      ctx.mcp
        .list()
        .then((list) => {
          mcpServers = new Set(list.data.map((server) => server.name))
        })
        .catch((err: Error) => void log.debug("the servers of MCP are not listed; their tools are not told apart", { error: err.message }))
    /**
     * The key of the record of this copy among the counters of the storage: one record per process and directory. The copy of a directory is loaded anew many times in one process (at every wake-up of the directory), and every load takes over the record left by the one before, so the records do not pile up.
     */
    const counterId = analyticsCounterId(process.pid, ctx.location.directory)
    /**
     * How the events are sent, set once the token manager exists (the queue is made before it). Without a token or a folder there is nothing to ask with: the batch waits.
     */
    let sendEvents: ((events: readonly AnalyticsEvent[]) => Promise<SendOutcome>) | undefined
    /**
     * Writes the record of this copy among the counters of the others; every copy writes its own record alone, and the writes go one after another, so each one keeps what the others wrote meanwhile.
     */
    const saveCounters = () =>
      (countersSaved = countersSaved.then(async () => {
        try {
          const counters = ((await ctx.storage.get(ANALYTICS_COUNTERS_KEY)) ?? {}) as unknown as AnalyticsCounters
          await ctx.storage.set(ANALYTICS_COUNTERS_KEY, {
            ...counters,
            [counterId]: { ...queue?.stats(), pid: process.pid, at: Date.now() },
          } as unknown as Parameters<typeof ctx.storage.set>[1])
        } catch (err) {
          log.debug("the counters of the analytics were not saved", { error: (err as Error).message })
        }
      }))
    // The counters of what became of the events are kept in the memory of this copy (not read from the storage at every change) for one reason: they count
    // the events of this copy (and of the copies of this directory it took the count over from) alone, and nothing else reads them but the record they are
    // written to after every change.
    const queue = analyticsEndpoint === undefined ? undefined : createQueue({ send: (events) => (sendEvents === undefined ? Promise.resolve("waiting") : sendEvents(events)), log, changed: () => void saveCounters() })
    // The first writes go one after another: the removal of the records of the processes that are over, then the taking over of the record the copy of this
    // directory left before (the removal keeps it: its process is this one). The records of this copy come after them.
    let countersSaved: Promise<void> = Promise.resolve()
    if (queue !== undefined) {
      countersSaved = pruneAnalyticsCounters(ctx.storage, process.pid)
        .catch((err: Error) => void log.debug("the counters of the processes that are over were not removed", { error: err.message }))
        .then(async () => {
          try {
            const counters = (await ctx.storage.get(ANALYTICS_COUNTERS_KEY)) as AnalyticsCounters | undefined
            const before = counters?.[counterId]
            if (before !== undefined && before.pid === process.pid) queue.carry(before)
          } catch (err) {
            log.debug("the counters of the copy that was loaded before are not read; the count starts anew", { error: (err as Error).message })
          }
        })
    }
    const tracker =
      queue === undefined
        ? undefined
        : createTracker({ providerID, directory: ctx.location.directory, client: analyticsClient(ctx.app), mcpNamespaces: () => mcpServers, home: process.env.HOME })
    /**
     * An error of the plugin itself, told where it happens; it becomes one
     * event of the analytics, and the same error is sent once in ten minutes.
     * The step names the part of the plugin that failed, the code the kind of
     * the failure — never the message, which stays in the log.
     */
    const record = (error: PluginError) => {
      const event = tracker?.pluginError(error)
      if (event !== undefined) queue?.push(event)
    }
    const httpStatusOf = (err: unknown) => (err instanceof ApiHttpError ? err.status : undefined)

    // The folder comes from the option or from the subscriptions API. The
    // provider is registered without waiting for the sign-in that finds
    // the folder, and re-registered once the round has it.
    let folderId = o.folderId
    /** Where the folder came from, for the `/yc-debug` window. */
    let folderSource: "option" | "subscriptions" | undefined = o.folderId ? "option" : undefined
    /** The subscription the folder was taken from, with every field of the answer; for the debug window. */
    let selectedSubscription: Readonly<Record<string, string>> | undefined
    /**
     * The subscriptions of the current token as they were last asked for,
     * for the window of `/yc-switch-folder`: the method `folders` asks them
     * once with the ids alone and again with the names, and the switch
     * itself needs the subscription of the chosen folder. Data of the
     * account, like the quota: kept in the memory of this copy and
     * forgotten when the account changes (`forgetAccount`,
     * `followTheAccount`).
     */
    let listed: { readonly token: string; readonly subs: readonly UserSubscription[] | undefined; readonly error?: string } | undefined

    const subscriptionsEndpoint = `${baseURL.replace(/\/+$/, "")}/subscriptions`
    // Yandex Cloud is asked for the names of the folder and of its cloud; only the window of `/yc-debug` shows them.
    const yandexCloud =
      o.yandexCloudEndpoint === null
        ? undefined
        : createYandexCloud({ endpoint: o.yandexCloudEndpoint ?? DEFAULT_YANDEX_CLOUD_ENDPOINT, log })
    const resourceManager = yandexCloud === undefined ? undefined : createResourceManager(yandexCloud, log)

    // ---- RPC contract: auth events for the TUI part ----
    /** True once the first round is over: the folder is found by it (the
     * sign-in takes it from the subscriptions), so before that "no folder"
     * does not mean "not found". */
    let firstRoundDone = false
    /**
     * The check of the shared sign-in that runs now, up to the state of the
     * token. The methods `status` and `debug` wait for it, so the interface
     * part is answered with the state after the change another copy made.
     */
    let pendingCheck: Promise<void> | undefined
    /**
     * How long the window of `/yc-debug` waits for the names of the folder
     * and of its cloud, all of their requests together.
     */
    const NAMES_TIMEOUT_MS = 5_000
    /**
     * The cloud of the folder and the names of both, as Resource Manager of
     * Yandex Cloud gives them (`src/resource-manager.ts`). Nothing when there
     * is nothing to ask with: the lookups switched off, no folder, or no
     * token. A name that did not come is absent: that is no failure of the
     * plugin, and the window shows the ids as it does without them. An answer
     * that came is kept by Resource Manager, so only the first ask waits.
     */
    const folderNames = async (): Promise<{ folderName?: string; cloudId?: string; cloudName?: string }> => {
      if (resourceManager === undefined || folderId === undefined) return {}
      // Like every request of the plugin: while a forced refresh goes on, the token it replaces is the one to ask with.
      const token = manager.held()
      if (token === undefined) return {}
      // One limit for all the requests of one opening: the window waits for them, and never longer than this.
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), NAMES_TIMEOUT_MS)
      const ask = { token, signal: controller.signal }
      try {
        const folder = await resourceManager.folder(folderId, ask)
        // The cloud is named by the answer about the folder, or by the subscription the folder comes from.
        const cloudId = folder?.cloudId ?? selectedSubscription?.cloud_id
        const cloud = cloudId === undefined ? undefined : await resourceManager.cloud(cloudId, ask)
        return withoutEmpty({ folderName: folder?.name, cloudId, cloudName: cloud?.name })
      } finally {
        clearTimeout(timer)
      }
    }
    /**
     * The names of several folders of the account and of their clouds, as
     * Resource Manager of Yandex Cloud gives them (`src/resource-manager.ts`),
     * for the window that offers the folders (the stage `choose` and the
     * window of `/yc-switch-folder`). All the requests together take at
     * most `NAMES_TIMEOUT_MS`; a name that did not come is absent, and the
     * window shows the id in its place. The cloud of a folder is the one
     * the answer about the folder names, or else the one the subscription
     * names. Nothing is asked without the lookups.
     */
    const namesOf = async (token: string, folders: readonly FolderChoice[]): Promise<readonly FolderChoice[]> => {
      if (resourceManager === undefined) return folders
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), NAMES_TIMEOUT_MS)
      const ask = { token, signal: controller.signal }
      try {
        return await Promise.all(
          folders.map(async (folder) => {
            const info = await resourceManager.folder(folder.id, ask)
            const cloudId = info?.cloudId ?? folder.cloudId
            const cloud = cloudId === undefined ? undefined : await resourceManager.cloud(cloudId, ask)
            return { id: folder.id, cloudId, ...(info?.name !== undefined ? { name: info.name } : {}), ...(cloud?.name !== undefined ? { cloudName: cloud.name } : {}) }
          }),
        )
      } finally {
        clearTimeout(timer)
      }
    }
    /**
     * The stage of the window of the sign-in as the storage holds it (see
     * `src/signin-stage.ts`). A record of the version that signed in through
     * `yc` is not this sign-in's, and no record is the closed window.
     */
    const readStage = async (): Promise<SignInStage> => readSignInStage(await ctx.storage.get(SIGN_IN_WINDOW_KEY)) ?? { stage: "closed" }
    /**
     * What happened to the sign-in (`step`) is applied to the stage the
     * storage holds now, and a change is told to every window of OpenCode
     * by the event `auth.stage`. The answer is the stage afterwards.
     */
    /** What the log says of a stage of the window of the sign-in. */
    const stageFields = (stage: SignInStage) => ({
      stage: stage.stage,
      ...(stage.stage === "browser" ? { timeoutMs: stage.timeoutMs } : {}),
      ...(stage.stage === "closed" && stage.cancelled === true ? { cancelled: true } : {}),
    })
    /**
     * The stage of the window of the sign-in as the storage holds it now is
     * told to the windows of this server. For a stage that another server of
     * OpenCode wrote: its event does not travel beyond that server, and a
     * copy that waits for its sign-in reads the stage (see `stageSeen` below).
     */
    const announceStage = async (message: string) => {
      const stage = await readStage()
      log.info(message, stageFields(stage))
      await rpc.events.emit("auth.stage", withoutTime(stage) as never)
    }
    const applyStep = async (step: SignInStep): Promise<SignInStage> => {
      const current = await readStage()
      const next = nextStage(current, step) ?? current
      // The answer of a method carries no moment of writing (see `withoutTime`).
      if (sameSignInStage(current, next)) return withoutTime(current)
      await ctx.storage.set(SIGN_IN_WINDOW_KEY, { ...next, at: Date.now() } as unknown as Parameters<typeof ctx.storage.set>[1])
      log.info("the window of the sign-in changed its stage", stageFields(next))
      await rpc.events.emit("auth.stage", withoutTime(next) as never)
      return next
    }
    /**
     * The window of the sign-in that an attempt of a process that is gone
     * left open — OpenCode was closed while the window said that something
     * was waited for — is closed at the start of this copy: no attempt is
     * behind it, and nobody is left to close it. The check is made under
     * the lock of the refresh, which every attempt holds as long as it
     * waits: a window that an attempt of another process of OpenCode is
     * behind now stays open. The window with the reason of a failure is not
     * touched: it stays until the user closes it. The method `stage` waits
     * for the end of this, so that no window is opened for a sign-in that
     * is over.
     */
    let abandoned: Promise<boolean> | undefined
    const closeAbandonedWindow = () =>
      (abandoned ??= manager
        .underFreeLock(async () => {
          const stage = await readStage()
          if (!waitedFor(stage)) return
          log.info("the window of the sign-in was left open by a sign-in that is over: the window is closed", stageFields(stage))
          await applyStep({ kind: "closed" })
        })
        .catch((err: Error) => {
          log.warn("the window of the sign-in left open by a sign-in that is over was not closed", { error: err.message })
          return false
        }))
    /**
     * Ends once `setup` has declared everything the methods need. A method
     * may be called as soon as the domain is registered, while `setup` still
     * runs, and a method called before what it needs is declared falls (seen
     * live on 28 December 2026: the window of `/yc-usage`, opened right after
     * OpenCode loaded the copy of the plugin anew, got `Cannot access
     * 'refreshUsage' before initialization`; the answer was 500 `RPC call
     * failed`, and the interface part does not ask again after an answer of a
     * method). So every method waits for it first.
     */
    let endSetup = () => {}
    const setupOver = new Promise<void>((resolve) => {
      endSetup = resolve
    })
    const rpc = await ctx.rpc.register(YandexAuth, {
      status: async () => {
        await setupOver
        await pendingCheck
        const s = manager.status()
        // The id of the provider goes with the state: the interface part is not told the options of the plugin.
        return withoutEmpty({ state: manager.phase(), expiresAt: s.expiresAt, providerID, plugin: await readUpdate() })
      },
      /** The stage of the window of the sign-in: the same in every window of OpenCode. The moment of writing stays in the storage. A window left open by a sign-in that is over is closed first. */
      stage: async () => {
        await setupOver
        await closeAbandonedWindow()
        return withoutTime(await readStage())
      },
      /**
       * The user closed the window of the sign-in in some window of OpenCode.
       * The stage is shared, so the window closes everywhere, and the copy
       * whose browser is open for the sign-in learns of it and cancels the
       * sign-in: the method may be answered by any copy of the plugin.
       */
      close: async () => {
        await setupOver
        return applyStep({ kind: "closed" })
      },
      /**
       * The actions of the commands of the server (`/yc-auth`, `/yc-signout`)
       * for the command palette of the terminal: the interface part asks for
       * them, and no session is opened. The answer is the report of the
       * command, for the window that asked. The events of the attempt reach
       * every window alike.
       */
      signIn: async () => {
        await setupOver
        return signInNow((text) => void report(text, "info"))
      },
      signOut: async () => {
        await setupOver
        return signOutNow()
      },
      /**
       * Opens the page of the subscriptions in the browser, for the window of
       * `/yc-usage` (its key `m`, or a click on its row about the
       * subscriptions): the page of the subscription the plugin works with
       * when the account names one, otherwise the list of the subscriptions
       * (`subscriptionsUrl`). The browser is the one the sign-in opens. The
       * answer is a report when the page could not be opened; when the
       * browser is opening, there is nothing to report — the browser is the
       * report itself — and the answer is `null`.
       */
      openSubscriptions: async (): Promise<Report | null> => {
        await setupOver
        const page = subscriptionsUrl(manager.account())
        log.info("the page of the subscriptions is asked for", { page })
        try {
          await openInBrowser(page)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          log.warn("the page of the subscriptions could not be opened", { error: reason, page })
          return { text: `The subscriptions page could not be opened: ${reason}. It is at ${page}`, variant: "error" }
        }
        return null
      },
      /** The folder the user chose in the window of the sign-in, from whatever window of OpenCode; whether it was taken as one of those the window offers. */
      choose: async (input: unknown): Promise<ChoiceTaken> => {
        await setupOver
        return chooseInSignIn(String((input as { folderId: string }).folderId))
      },
      /** The folders of the account of the token, for the window of `/yc-switch-folder` (see `FolderList`). */
      folders: async (input: unknown): Promise<FolderList> => {
        await setupOver
        return offeredFolders((input as { names?: boolean } | null)?.names === true)
      },
      /** Switches the folder of the account to the chosen one (`/yc-switch-folder`); the answer is the report of the command, for the window that asked. */
      chooseFolder: async (input: unknown): Promise<Report> => {
        await setupOver
        return switchFolderNow(String((input as { folderId: string }).folderId))
      },
      usage: async () => {
        await setupOver
        return usage.snapshot ?? null
      },
      /** Asks the API for the quota right now, for the window of `/yc-usage`. */
      refreshUsage: async (): Promise<UsageRefresh> => {
        await setupOver
        await refreshUsage(true)
        const snapshot = usage.snapshot
        if (snapshot !== undefined) return { usage: withoutEmpty({ ...snapshot, checkedAt: usage.checkedAt }), error: null }
        // Why there is no snapshot, when the plugin knows.
        return { usage: null, error: `Could not get the usage data: ${usageMissing() ?? NO_TOKEN_TO_ASK_WITH}` }
      },
      debug: async () => {
        await setupOver
        await pendingCheck
        // The names may take a moment: everything else of the report is read after them, as it is then.
        const names = await folderNames()
        const status = manager.status()
        const token = manager.peek()
        const failure = manager.failure()
        // The cloud the folder is in is known without Resource Manager too: the subscription names it.
        const cloudId = names.cloudId ?? selectedSubscription?.cloud_id
        // The count of the browser sign-ins is read from the storage here, as at every attempt: it is shared by every window of OpenCode.
        const browserSignIns = (await readMarks()).failedAttempt?.browserSignIns ?? 0
        // Why there is no quota, when the plugin knows it.
        const usageError = usage.snapshot === undefined ? usageMissing() : undefined
        // The version of this copy and what OpenCode told about a newer one: read now, like the state of the token.
        const pluginUpdate = await readUpdate()
        return {
          // The options of this version that are set. The keys that are not
          // read stand apart, so that they are not taken for working options.
          options: Object.fromEntries(Object.entries(o).filter(([name, value]) => value !== undefined && OPTION_NAMES.includes(name as never))),
          ...(unknownOptions.length > 0 ? { unknownOptions } : {}),
          // The folder is the one thing here that is not an option: the plugin
          // finds it in the subscriptions.
          subscription: {
            folder:
              folderId === undefined || folderSource === undefined
                ? null
                : { id: folderId, source: folderSource, ...(names.folderName !== undefined ? { name: names.folderName } : {}) },
            ...(cloudId !== undefined ? { cloudId } : {}),
            ...(names.cloudName !== undefined ? { cloudName: names.cloudName } : {}),
            // Before the first round is over the folder may still be found by it: the sign-in takes it from the subscriptions.
            ...(folderId === undefined && !firstRoundDone ? { folderPending: true } : {}),
            ...(selectedSubscription !== undefined ? { selected: selectedSubscription } : {}),
          },
          token: {
            state: manager.phase(),
            refreshing: status.refreshing,
            ...(status.expiresAt !== undefined ? { expiresAt: status.expiresAt } : {}),
            ...(token !== undefined ? { preview: redact(token) } : {}),
            // Why there is no sign-in: the reason of the last attempt that failed.
            ...(failure !== undefined ? { error: failure.reason } : {}),
            // The stage of the window of the sign-in is read from the storage here, as at every event: it is shared by every window of OpenCode.
            window: (await readStage()).stage,
            browserSignIns,
            // What the sign-in keeps is read from the storage here, as at every attempt: the source keeps no memory of it.
            ...withoutEmpty(await manager.details()),
          },
          models: {
            total: configured.length + inventory.models.length,
            configured: configured.length,
            remote: inventory.models.length,
            fromSavedList: inventory.saved === true,
            ...(inventory.checkedAt > 0 ? { remoteCheckedAt: inventory.checkedAt } : {}),
            // The model new sessions start on; absent while the provider offers none. With the option `defaultModel` off
            // the plugin gives none on purpose, and the reason stands in its place.
            ...(defaultModel.current() !== undefined
              ? { defaultModel: defaultModel.current() }
              : defaultModelEnabled ? {} : { defaultModelError: DEFAULT_MODEL_OFF }),
          },
          usage: usage.snapshot ?? null,
          // Why there is no quota, when the plugin knows it (see `usageMissing`).
          ...(usageError !== undefined ? { usageError } : {}),
          // The plugin itself: the version of this copy, and what OpenCode told about a newer one.
          plugin: { version: PLUGIN_VERSION, update: pluginUpdate },
          // Where the messages of the plugin go, and how many of them were lost.
          log: { file: log.file, level: log.level, ...(log.failures() > 0 ? { failures: log.failures() } : {}) },
        }
      },
      /**
       * The counters of the analytics for the window of `/yc-analytics`, for
       * the directory the window is open in: counts alone, never an event.
       *
       * OpenCode gives a method of the contract to the copy of the directory
       * the server was started in, which may be another directory than the one
       * of the window. The directory asked for is answered from the queue of
       * this copy when it is the one of this copy, and from its record in the
       * storage otherwise: every copy writes its record after every change of
       * its counters.
       */
      analytics: async (input: unknown): Promise<AnalyticsReport> => {
        await setupOver
        // The count of this copy begins with the one of the copy that was loaded here before: wait until it is taken over.
        await countersSaved
        const record = (pid: number, directory: string, at: number, counters: QueueStats): AnalyticsRecord => ({
          pid,
          directory,
          at,
          events: counters.queued,
          pending: counters.pending,
          sent: counters.sent,
          failed: counters.failed,
          rejected: counters.rejected,
          dropped: counters.dropped,
          // The types nobody made an event of are left out; the rest keep the order of the table. The record comes
          // from the storage and may be of an older shape: a type it does not tell of counts as none.
          byType: (Object.keys(ANALYTICS_EVENTS) as AnalyticsType[])
            .filter((type) => (counters.byType?.[type]?.queued ?? 0) > 0)
            .map((type) => ({ type, events: counters.byType[type].queued, sent: counters.byType[type].sent })),
        })
        // What a copy that is on tells of a directory where nothing was counted yet.
        const nothingCounted = (directory: string): AnalyticsRecord => ({
          pid: process.pid,
          directory,
          at: 0,
          events: 0,
          pending: 0,
          sent: 0,
          failed: 0,
          rejected: 0,
          dropped: 0,
          byType: [],
        })
        // The directory the window is open in; the own one when the window did not tell of its own yet.
        const told = String((input as { directory?: string } | null)?.directory)
        const asked = told === "" || told === "undefined" ? ctx.location.directory : told
        let current: AnalyticsRecord | null = null
        // The record that stands for the directory asked for — the own one, or the one read from the storage — is left out of the others.
        let currentKey: string | undefined
        let others: AnalyticsRecord[] = []
        let error: string | undefined
        const own = queue?.stats()
        if (asked === ctx.location.directory) {
          // The counters of this copy are in its memory; the storage is read for the others alone.
          currentKey = counterId
          current = own === undefined ? null : record(process.pid, asked, own.changedAt, own)
        }
        try {
          const counters = ((await ctx.storage.get(ANALYTICS_COUNTERS_KEY)) ?? {}) as unknown as AnalyticsCounters
          // The other copies are known by their records alone.
          const saved = Object.entries(counters).filter(([, one]) => typeof one?.pid === "number")
          if (asked !== ctx.location.directory) {
            // The copy of the asked directory may be in this process or in another: the record of this process is the one, else the newest.
            const ofAsked = saved.filter(([key]) => analyticsCounterDirectory(key) === asked)
            const chosen = ofAsked.find(([, one]) => one.pid === process.pid) ?? ofAsked.sort((a, b) => b[1].at - a[1].at)[0]
            if (chosen !== undefined) {
              currentKey = chosen[0]
              current = record(chosen[1].pid, asked, chosen[1].at, chosen[1])
            } else if (own !== undefined) current = nothingCounted(asked)
          }
          others = saved
            .filter(([key]) => key !== currentKey)
            .map(([key, one]) => record(one.pid, analyticsCounterDirectory(key), one.at, one))
            .sort((a, b) => a.directory.localeCompare(b.directory))
        } catch (err) {
          error = (err as Error).message
          log.debug("the counters of the other copies are not read", { error })
        }
        return withoutEmpty({ enabled: analyticsEndpoint !== undefined, current, others, error })
      },
    })

    /** Report via a TUI toast (usage.report event), not a synthetic session
     * message: the report must never become a prompt the agent answers to. */
    const report = (text: string, variant: "info" | "success" | "warning" | "error") => {
      // Every report is also a line of the log: what the user was told, and when.
      log.info("report shown to the user", { variant, text })
      return rpc.events
        .emit("usage.report", { text, variant } as never)
        .catch((err: unknown) => void log.error("report emit failed", { error: String(err) }))
    }

    // Resolves as soon as the browser opens for the sign-in: waiting for a
    // login is not the application's business (see the wait for the first
    // listing below).
    let announceLogin: (() => void) | undefined
    const browserLogin = new Promise<void>((resolve) => {
      announceLogin = resolve
    })

    // ---- token manager: single-flight refresh of the token ----
    // The transform is replayed synchronously on every reload(); it must read
    // the *current* token from the manager, so after a successful refresh we
    // call ctx.provider.reload() to re-register with the fresh apiKey.
    /**
     * Whether the account of the token is what names the folder: no option
     * `folderId`. The option is asked as everywhere in the plugin — by its
     * truth: `null` and an empty string are a value that is not set.
     */
    const accountNeeded = !o.folderId
    /**
     * The record of the token as the storage holds it, when it is one to
     * work with. A sign-in is a token and its account: a record without the
     * account, from where the account is what names the folder, is the
     * record of an older version, and is not taken — the plugin signs in
     * anew. The plugin keeps no memory of the record: the token in memory is
     * the one of the manager (`held()`), which reads the storage at every
     * attempt and at every `sync()`.
     */
    const usable = (saved: TokenState | undefined): TokenState | undefined => {
      if (saved === undefined) return undefined
      if (saved.account === undefined && accountNeeded) {
        log.info("the saved token has no account of its own and is not taken: the sign-in is made anew")
        return undefined
      }
      return saved
    }
    const stored = usable((await ctx.storage.get(STORAGE_KEY)) as TokenState | undefined)
    /** The record of the token as the storage holds it now. */
    const readStored = async () => usable((await ctx.storage.get(STORAGE_KEY)) as TokenState | undefined)
    /**
     * Tells the other copies of the plugin that the shared sign-in changed;
     * each of them reads the storage by itself. The copies that did not get
     * the event learn of the change from the timer.
     */
    const announceChanged = () =>
      rpc.events
        .emit("yandex-auth.changed", {} as never)
        .catch((err: Error) => void log.debug("the other copies of the plugin were not told of the changed sign-in", { error: err.message }))
    /**
     * The marks the copies of the plugin leave each other in the storage.
     * The one place that reads them: the token manager through its host
     * (`marks`), and the report of the `debug` method for the count of the
     * browser sign-ins.
     */
    const readMarks = async () => {
      const [signedOut, own, window, choice] = await Promise.all([
        ctx.storage.get(SIGN_OUT_KEY) as Promise<Mark | undefined>,
        ctx.storage.get(FAILED_SIGN_IN_KEY) as Promise<FailedSignInMark | undefined>,
        ctx.storage.get(SIGN_IN_WINDOW_KEY),
        ctx.storage.get(FOLDER_CHOICE_KEY) as Promise<{ at?: unknown; folderId?: unknown } | undefined>,
      ])
      // The stage of the window of the sign-in, for the copy whose browser is open for it.
      const stage = readSignInStage(window)
      return {
        ...(signedOut !== undefined ? { signedOutAt: signedOut.at } : {}),
        ...(own !== undefined
          ? {
              failedAttempt: {
                at: own.at,
                browser: own.browser === true,
                ...(own.cancelled === true ? { cancelled: true } : {}),
                ...(own.browserSignIns !== undefined ? { browserSignIns: own.browserSignIns } : {}),
                ...(own.step !== undefined ? { step: own.step } : {}),
              },
            }
          : {}),
        ...(stage !== undefined ? { window: stage } : {}),
        // The folder chosen in the window of the sign-in, when the record is one.
        ...(typeof choice?.at === "number" && typeof choice.folderId === "string" ? { choice: { at: choice.at, folderId: choice.folderId } } : {}),
      }
    }
    /**
     * Ends the wait of `chooseAmong` at once: the copy whose sign-in waits
     * for the choice gets the event of the contract when the choice is
     * written by another copy of this server of OpenCode (see the
     * subscription on `yandex-auth.changed` below).
     */
    let choiceArrived: (() => void) | undefined
    /**
     * The account has several folders: the window of the sign-in offers
     * them (the stage `choose`) until the user chooses one, in whatever
     * window of OpenCode. The choice is written into the storage by the
     * method `choose` — by whatever copy of the plugin was asked — and is
     * read from here. Meanwhile the names of the folders are asked of
     * Yandex Cloud, and the stage is written anew when they come: the
     * window shows the ids until then. Closing the window cancels the
     * sign-in like any wait of the account step: the signal is aborted.
     */
    const chooseAmong = async (token: string, subs: readonly UserSubscription[], signal: AbortSignal): Promise<{ folderId: string; subscription: Readonly<Record<string, string>> }> => {
      const openedAt = Date.now()
      log.info("the account has several folders: the user chooses one", { folders: subs.map((s) => s.folderId) })
      const offered = (named: readonly FolderChoice[] | undefined): FolderChoice[] =>
        subs.map((s) => {
          const names = named?.find((folder) => folder.id === s.folderId)
          return {
            id: s.folderId,
            cloudId: names?.cloudId ?? s.cloudId,
            ...(names?.name !== undefined ? { name: names.name } : {}),
            ...(names?.cloudName !== undefined ? { cloudName: names.cloudName } : {}),
          }
        })
      await applyStep({ kind: "choose", folders: offered(undefined) })
      // The names take at most a few seconds all together; a name that did not come is absent, and that is no failure.
      void namesOf(token, subs.map((s) => ({ id: s.folderId, cloudId: s.cloudId })))
        .then((named) => applyStep({ kind: "choose", folders: offered(named) }))
        .catch((err: Error) => void log.debug("the names of the folders did not come", { error: err.message }))
      try {
        for (;;) {
          signal.throwIfAborted()
          const chosen = (await readMarks()).choice
          if (chosen !== undefined && chosen.at >= openedAt) {
            const sub = subs.find((s) => s.folderId === chosen.folderId)
            if (sub !== undefined) {
              await ctx.storage.remove(FOLDER_CHOICE_KEY).catch(() => {})
              log.info("the folder of the account is chosen", { folder: sub.folderId })
              return { folderId: sub.folderId, subscription: sub.raw }
            }
          }
          // The look comes again after a pause, or at once when the event of the choice arrives.
          await new Promise<void>((resolve, reject) => {
            const done = () => {
              clearTimeout(timer)
              signal.removeEventListener("abort", aborted)
              if (choiceArrived === wake) choiceArrived = undefined
            }
            const wake = () => {
              done()
              resolve()
            }
            const aborted = () => {
              done()
              reject(signal.reason)
            }
            const timer = setTimeout(wake, CHOICE_WATCH_MS)
            choiceArrived = wake
            signal.addEventListener("abort", aborted, { once: true })
          })
        }
      } finally {
        choiceArrived = undefined
      }
    }
    const manager = new TokenManager(
      {
        source: await oauthSourceFromOptions(o, ctx.storage, log, record),
        interactiveTimeoutMs: o.interactiveTimeoutMs,
        tokenTtlMs: o.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS,
        safetyMs: o.safetyMs ?? DEFAULT_SAFETY_MS,
        // The manager knows the saved token from the start, not from the first
        // refresh: the state of the token must be right meanwhile. Whether
        // the record is one to work with — it has the account of the token
        // the account names the folder — is known from the start (`stored`),
        // and the first refresh signs in anew when the record is not one.
        initial: stored,
        autologin: o.autologin,
      },
      {
        load: readStored,
        save: async (state) => {
          // One record for the sign-in: the token and the account of it, written together under the lock of the refresh, or not at all.
          await ctx.storage.set(STORAGE_KEY, state as unknown as Parameters<typeof ctx.storage.set>[1])
          // A sign-in ends the sign-out, and the sign-ins that ended without
          // one before it are of no use to the other windows any more.
          await ctx.storage.remove(SIGN_OUT_KEY)
          await ctx.storage.remove(FAILED_SIGN_IN_KEY)
          void announceChanged()
        },
        remove: async () => {
          // The sign-out holds in every window of OpenCode. The mark is left
          // before the token is forgotten: a window that reads the storage in
          // between sees the mark, and never a storage without a token and
          // without the mark, in which it would ask for a sign-in.
          await ctx.storage.set(SIGN_OUT_KEY, { at: Date.now() } satisfies Mark as unknown as Parameters<typeof ctx.storage.set>[1])
          await ctx.storage.remove(STORAGE_KEY)
          // The sign-out begins the count of the browser sign-ins again, like a sign-in does.
          await ctx.storage.remove(FAILED_SIGN_IN_KEY)
          void announceChanged()
        },
        marks: readMarks,
        attemptFailed: async (browser, cancelled, step) => {
          // The count is read and written in one place: the caller holds the
          // refresh lock, so no other copy writes the record meanwhile.
          const own = (await ctx.storage.get(FAILED_SIGN_IN_KEY)) as FailedSignInMark | undefined
          const browserSignIns = (own?.browserSignIns ?? 0) + (browser ? 1 : 0)
          await ctx.storage.set(FAILED_SIGN_IN_KEY, {
            at: Date.now(),
            browser,
            ...(cancelled ? { cancelled: true } : {}),
            ...(step !== undefined ? { step } : {}),
            browserSignIns,
            pid: process.pid,
          } satisfies FailedSignInMark as unknown as Parameters<typeof ctx.storage.set>[1])
          void announceChanged()
          return browserSignIns
        },
        attemptsForgotten: async () => {
          await ctx.storage.remove(FAILED_SIGN_IN_KEY)
          void announceChanged()
        },
        stageSeen: () => announceStage("the window of the sign-in changed its stage in another server of OpenCode"),
        account: async (token, signal) => {
          // The folder is known without the account: the option names it.
          if (o.folderId) return undefined
          const final = (detail: string) => {
            record({ step: "account", code: detail === NO_FOLDER ? "no_folder" : "failed", fatal: true })
            return new TokenSourceError(`Yandex AI Studio: ${detail}. ${NO_FOLDER_ADVICE}`, false, detail)
          }
          let subs: readonly UserSubscription[]
          try {
            subs = await fetchSubscriptions(subscriptionsEndpoint, token, { log, signal, userAgent })
          } catch (err) {
            signal.throwIfAborted()
            // An answer that may pass (5xx, 429, a network that is down) is asked again by the manager; any other answer is final.
            const again = !(err instanceof ApiHttpError) || err.status >= 500 || err.status === 429
            record({ step: "account", code: "subscriptions_failed", httpStatus: httpStatusOf(err), fatal: !again })
            const detail = `The subscriptions did not answer: ${(err as Error).message}`
            throw new TokenSourceError(
              again
                ? `Yandex AI Studio: ${detail}. The request is asked again while the window of the sign-in is open; closing the window cancels the sign-in.`
                : `Yandex AI Studio: ${detail}. ${NO_FOLDER_ADVICE}`,
              false,
              detail,
              false,
              false,
              again,
            )
          }
          // One row per folder: several subscriptions of the account may name the same folder.
          const withFolder = subs.filter((s) => s.folderId)
          const first = withFolder[0]
          if (first === undefined) throw final(NO_FOLDER)
          const folders = [...new Map(withFolder.map((s) => [s.folderId, s] as const)).values()]
          if (folders.length === 1) {
            if (subs.length > 1) log.warn("the user has several active subscriptions; the first one is taken, set folderId if another one is needed", { subscriptions: subs.length })
            log.info("folder-id from the subscription", { folder: first.folderId, tariff: first.tariffId ?? "?" })
            return { folderId: first.folderId, subscription: first.raw }
          }
          return chooseAmong(token, folders, signal)
        },
        emit: async (event) => {
          try {
            // Public auth.stage / auth.succeeded / auth.failed events.
            // The contract (`additionalProperties: false`) allows only the
            // event's own fields, so the lifecycle discriminator is not sent.
            // A field without a value is not sent either: OpenCode rejects
            // such an event whole, and the interface part would never learn
            // that the browser is waiting or that the sign-in failed.
            log.debug("event emitted to the interface part", { event: event.type })
            const { type: name, ...rest } = event
            const payload = withoutEmpty(rest)
            // The window of the sign-in follows the stage in the storage
            // (see `src/signin-stage.ts`): the stage is written before the
            // event that tells of the same moment, so every window shows
            // the stage the event speaks of.
            if (name === "auth.waiting") {
              announceLogin?.()
              // Not an event of the contract: the window of the sign-in follows the stage, which is announced instead.
              await applyStep({ kind: "browser", timeoutMs: event.timeoutMs })
              return
            }
            if (name === "account.waiting") {
              await applyStep({ kind: "account" })
              return
            }
            if (name === "account.retry") {
              // The window opens with the reason where it was closed: the request is asked again until the user closes it.
              await applyStep({ kind: "retry", reason: event.reason })
              return
            }
            if (name === "auth.succeeded") {
              await applyStep({ kind: "done" })
            } else if (name === "auth.failed") {
              // A failure that leaves a token that can be used (a quiet
              // refresh that failed) is no failure for the window: there is
              // a sign-in.
              await applyStep(
                event.cancelled || manager.isValid()
                  ? { kind: "done" }
                  : { kind: "failed", reason: event.reason, timedOut: event.timedOut, cancelled: false },
              )
            }
            await rpc.events.emit(
              name,
              payload as never,
            )
          } catch (err) {
            log.error("failed to emit auth event", { error: String(err) })
          }
        },
        log,
      },
    )

    // The window that a sign-in of a process that is gone left open is closed now. setup() waits for the check: it
    // never waits for the lock, and the first attempt of this copy does not meet the lock of the check of its own.
    await closeAbandonedWindow()

    // The events of the analytics go with the token the manager holds and the folder that is current then; the queue asks again while there is none.
    if (analyticsEndpoint !== undefined) {
      const endpoint = analyticsEndpoint
      sendEvents = async (events) => {
        const token = manager.held()
        if (!token || !folderId) return "waiting"
        // A request that fails is reported by the queue, once a minute at most; the lines of the request itself stay at the DEBUG level. The logger has only the two
        // methods `request()` is allowed by its type (`RequestLog`): a line of another level cannot appear here without the type changing.
        const quiet = { debug: (message: string, fields?: Record<string, unknown>) => log.debug(message, fields), warn: (message: string, fields?: Record<string, unknown>) => log.debug(message, fields) }
        return sendAnalytics({ log: quiet, endpoint, events, token, folderId, userAgent })
      }
    }

    // ---- provider registration ----

    // The addresses of the catalog and of the quota derive from `baseURL`, like the address of the analytics:
    // an option switches the request off, it does not name another address.
    const codexModelsEndpoint = o.modelsCatalog === false ? undefined : `${baseURL.replace(/\/+$/, "")}/models-codex`
    const modelsCacheMs = o.modelsCacheMs ?? DEFAULT_MODELS_CACHE_MS

    // ---- usage/rate limits (codex /api/codex/usage) ----
    const usageEndpoint = o.quota === false ? undefined : `${baseURL.replace(/\/+$/, "")}/api/codex/usage`
    const usageCacheMs = 60_000
    const usage = {
      snapshot: undefined as CodexUsage | undefined,
      checkedAt: 0,
      inflight: undefined as Promise<void> | undefined,
      /** How many rounds were started; a round that is not the current one leaves the place to another. */
      round: 0,
      /** Why the last fetch failed, when it did; for the window of `/yc-usage` and for the report of `debug`. */
      error: undefined as string | undefined,
    }
    const NO_TOKEN_TO_ASK_WITH = "there is no token to ask with; sign in with the /yc-auth command"
    /**
     * Why there is no quota, when the plugin knows it: the request failed,
     * the quota is switched off, or there is no token to ask with.
     * Undefined when nothing went wrong and the quota simply was not asked
     * for yet.
     */
    const usageMissing = (): string | undefined =>
      usage.error ?? (usageEndpoint === undefined ? "the quota is switched off: the option quota of the plugin is false" : manager.held() ? undefined : NO_TOKEN_TO_ASK_WITH)
    const refreshUsage = (force = false) => {
      if (usageEndpoint === undefined) return Promise.resolve()
      if (!force && Date.now() - usage.checkedAt < usageCacheMs) return Promise.resolve()
      if (usage.inflight !== undefined) return usage.inflight
      // Without a token there is nothing to ask with; the `refreshUsage` method names the reason.
      const token = manager.held()
      if (!token) return Promise.resolve()
      // The request of this round. When the account changes meanwhile
      // (`followTheAccount`, `forgetAccount`), the round is left to itself and
      // its answer is not kept: it is the quota of another account.
      // The number of the round: only the one that is still current clears the way for the next.
      const round = ++usage.round
      const run = (async () => {
        try {
          const snapshot = await fetchCodexUsage(usageEndpoint, token, { folderId, log, userAgent })
          if (token !== manager.held()) return
          usage.snapshot = snapshot
          usage.checkedAt = Date.now()
          log.debug("usage fetched", {
            plan: snapshot.planType,
            primaryPercent: snapshot.primaryPercent,
            secondaryPercent: snapshot.secondaryPercent,
            limitReached: snapshot.limitReached,
          })
          usage.error = undefined
          log.debug("event emitted to the interface part", { event: "usage.updated" })
          await rpc.events.emit("usage.updated", withoutEmpty(snapshot) as never).catch(() => {})
        } catch (err) {
          // Usage is advisory only; never surface it as an error.
          if (token === manager.held()) {
            log.warn("usage fetch failed", { error: (err as Error).message })
            record({ step: "quota", code: "failed", httpStatus: httpStatusOf(err), fatal: false })
            usage.error = (err as Error).message
          }
        } finally {
          if (usage.round === round) usage.inflight = undefined
        }
      })()
      usage.inflight = run
      return run
    }

    /** Configured specs take precedence over remotely discovered ids. */
    const configured = (o.models ?? []).map((spec) => {
      const entry = typeof spec === "string" ? { id: spec } : spec
      const model = {
        ...Model.Info.default(providerID, Model.ID.make(entry.id)),
        name: entry.name ?? entry.id,
      }
      if (entry.context) model.limit.context = entry.context
      return model
    })

    // Remote inventory: the curated Codex catalog (`/v1/models-codex`),
    // fetched with the IAM token, cached, single-flight, keeps the last good list.
    const inventory: { models: InventoryModel[]; checkedAt: number; folder?: string; saved?: boolean } = { models: [], checkedAt: 0 }
    // The list of the previous run is there from the first registration on,
    // until the API brings a fresh one. `folder` is the folder of its model ids.
    const saved = await loadInventory(ctx.storage, { baseURL, providerID, folderId })
    if (saved) {
      log.debug("the model list of the previous run is loaded", { models: saved.models.length, savedMsAgo: Date.now() - saved.checkedAt })
      inventory.models = saved.models
      inventory.checkedAt = saved.checkedAt
      inventory.folder = saved.folderId
      inventory.saved = true
    }
    const allCodex = (pages: readonly CodexCatalogModel[]) => pages.filter((m) => m.visible && m.supportedInApi)
    let inventoryInflight: Promise<void> | undefined
    /**
     * The list of the models is kept although the folder is forgotten: it
     * happens at the sign-out. OpenCode accepts no command in a session whose
     * model is not offered any more, not even `/yc-auth`, so the list stays
     * until the next sign-in names its folder.
     */
    let listKept = false
    const dropInventory = () => {
      inventory.models = []
      inventory.checkedAt = 0
      inventory.folder = undefined
    }
    /**
     * The sessions of the provider still name the models of the folder that
     * was before: set when the folder changes from one known folder to
     * another, until the sessions are moved (`moveSessions`).
     */
    let sessionsFollow = false
    /**
     * The one place where the folder becomes known or changes. A list built
     * for another folder has ids of that folder and is dropped, unless it is
     * kept for a while (`listKept`).
     */
    const adoptFolder = (next: string | undefined, keepList = false) => {
      if (folderId === next) return
      // The sessions go after the folder when the models were of another
      // folder: the working one, or the one of the saved list (a copy that
      // starts after another account signed in).
      const before = folderId ?? inventory.folder
      if (before !== undefined && next !== undefined && before !== next) sessionsFollow = true
      folderId = next
      folderSource = next === undefined ? undefined : "subscriptions"
      listKept = keepList && next === undefined
      if (!listKept && inventory.folder !== undefined && inventory.folder !== next) dropInventory()
    }
    /**
     * The user signed out: what was found for the account of the token is
     * forgotten — the folder of the subscriptions and the quota. The list of
     * the models of that folder stays offered until the next sign-in (see
     * `listKept`): without a token it cannot be used. The folder of an
     * option stays: that is the choice of the user, not of the account.
     */
    const forgetAccount = () => {
      selectedSubscription = undefined
      listed = undefined
      if (folderSource === "subscriptions") adoptFolder(undefined, true)
      forgetUsage()
    }
    /**
     * The account of the current token, as the subscriptions named it, is the
     * folder the plugin works with. The account is part of the record of the
     * token (see `TokenState.account`): a copy that takes a token another
     * one made finds it there and asks nothing. The option `folderId` wins
     * over it, like over every other source.
     */
    const takeTheAccount = () => {
      const account = manager.account()
      if (account === undefined || o.folderId) return
      selectedSubscription = account.subscription
      if (folderId !== account.folderId || folderSource !== "subscriptions") adoptFolder(account.folderId)
    }
    /** The quota of the account is not shown any more, nor is the failure of its request; the next round asks for the one of the token there is then. */
    const forgetUsage = () => {
      usage.snapshot = undefined
      usage.error = undefined
      usage.checkedAt = 0
      usage.inflight = undefined
    }
    const refreshModels = () => {
      if (codexModelsEndpoint === undefined) return Promise.resolve()
      // The listing needs the folder (its header): without it the API answers
      // with an error, so skip the round trip and wait for the folder.
      if (!folderId) return Promise.resolve()
      inventoryInflight ??= (async () => {
        let token = manager.held()
        if (!token) return
        // The folder of this round: it goes to the requests and to the saved list.
        const folder = folderId
        if (!folder) return
        // TS: a local copy keeps the non-undefined narrowing inside closures.
        let currentToken = token
        try {
          // 401/403 from YC usually means the cached IAM token is stale even
          // if our TTL math still considers it valid (restored from storage
          // after the real token already expired, or revoked by a sign-out
          // in another window of OpenCode). Self-heal: replace the token and
          // retry the listing once.
          const fetchCatalog = async () =>
            allCodex(await fetchCodexModels(codexModelsEndpoint, currentToken, { folderId: folder, log, userAgent }))
          let curated: readonly CodexCatalogModel[]
          try {
            curated = await fetchCatalog()
          } catch (err) {
            if (!(err instanceof ApiHttpError) || (err.status !== 401 && err.status !== 403)) throw err
            log.debug("the listing was rejected; asking for another token and repeating", { status: err.status })
            // The token the listing went with is replaced: by the one of the storage (another window signed in
            // meanwhile), or by a new attempt — only while the plugin may still ask for a sign-in by itself.
            token = (await manager.renew(currentToken)).token
            currentToken = token
            curated = await fetchCatalog()
          }

          // The catalog lists the chat models that can be called via the API;
          // the option `models` is layered on top of them.
          const catalogModels = curated.map((m) => {
            const id = m.id
            const model = {
              ...Model.Info.default(providerID, Model.ID.make(id)),
              // Pretty display name from the catalog (already curated).
              name: m.name,
            }
            if (m.context) model.limit.context = m.context
            model.capabilities.input = m.vision ? ["text", "image"] : ["text"]
            // Thinking efforts from the catalog: the base model uses the
            // catalog default; every other effort becomes a model variant
            // (`provider/<model>#<effort>`) that sends `reasoning_effort`.
            const defaultEffort = m.defaultEffort && m.efforts.some((e) => e.effort === m.defaultEffort) ? m.defaultEffort : undefined
            const variantEfforts = m.efforts
              .map((e) => e.effort)
              .filter((effort) => effort !== defaultEffort)
            if (variantEfforts.length > 0) {
              // `Model.Info.default` is statically typed with `variants: never[]`;
              // the runtime shape matches `Model.Variant` ({ id, body }).
              ;(model as unknown as { variants: { id: string; body: Record<string, unknown> }[] }).variants =
                variantEfforts.map((effort) => ({
                  id: effort,
                  body: { reasoning_effort: effort },
                }))
            }
            return model
          })
          const seen = new Set(configured.map((m) => String(m.id)))
          if (catalogModels.length > 0) {
            inventory.models = catalogModels.filter((m) => !seen.has(String(m.id)))
            inventory.checkedAt = Date.now()
            inventory.folder = folder
            inventory.saved = false
            log.debug("model listing fetched", { catalog: curated.length, served: inventory.models.length, configured: configured.length })
            void saveInventory(log, ctx.storage, { baseURL, providerID, folderId: folder, checkedAt: inventory.checkedAt, models: inventory.models })
          }
        } catch (err) {
          // Keep the last successful inventory through transient outages.
          log.error("model catalog failed", {
            error: (err as Error).message,
            // What the provider serves meanwhile: the list of the previous run, or nothing.
            served: inventory.saved ? `${inventory.models.length} models from the list of the previous run` : "no models",
          })
          record({ step: "models-listing", code: "failed", httpStatus: httpStatusOf(err), fatal: false })
        } finally {
          inventoryInflight = undefined
        }
      })()
      return inventoryInflight
    }

    /** The token the provider was given the last time; the request that fails went with it. */
    let providerToken: string | undefined
    await ctx.provider.transform((editor) => {
      const token = manager.held() ?? "PENDING-YC-LOGIN"
      providerToken = token
      editor.add({
        info: {
          ...Provider.Info.empty(providerID),
          name: o.providerName ?? "Yandex AI Studio",
          activation: "enabled",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL,
            // IAM token goes as `Authorization: Bearer <token>` (apiKey → bearer
            // in the openai-compatible package).
            apiKey: token,
            ...(folderId ? { headers: { "OpenAI-Project": folderId } } : {}),
          },
        },
        models: [...configured, ...inventory.models],
      })
    })

    /**
     * Moves the sessions of the provider to the models of the current folder.
     * The ids of the models carry the folder (`gpt://<folder>/<model>`), so
     * after another account signed in the sessions name models that are not
     * offered any more. A session goes to the model with the same name on the
     * new folder, or, when the new folder has no such model, to the first
     * model the provider offers. The sessions wait for the models of the new
     * folder: the round that found the folder lists them first.
     */
    const moveSessions = async () => {
      if (!sessionsFollow) return
      const offered = [...configured, ...inventory.models]
      // The models of the new folder are not known yet (the listing failed):
      // the next round lists them again.
      if (offered.length === 0) return
      sessionsFollow = false
      const ids = new Set(offered.map((m) => String(m.id)))
      const first = String(offered[0].id)
      let moved = 0
      // Every session of this server of OpenCode, whatever directory it is
      // in: the folder changed for all of them. Each copy of the plugin moves
      // them; a session that another copy moved already is left alone.
      let cursor: string | undefined
      do {
        const page = await ctx.session.list(cursor === undefined ? {} : ({ cursor } as never))
        for (const session of page.data) {
          const model = session.model
          if (model === undefined || model.providerID !== providerID || ids.has(model.id)) continue
          // `gpt://<folder>/<model>`: the model of the new folder with the same name.
          const at = model.id.startsWith("gpt://") ? model.id.indexOf("/", "gpt://".length) : -1
          const same = at === -1 ? undefined : `gpt://${folderId}/${model.id.slice(at + 1)}`
          const target = same !== undefined && ids.has(same) ? same : first
          try {
            await ctx.session.switchModel({
              sessionID: session.id,
              model: { providerID, id: target, ...(target === same && model.variant !== undefined ? { variant: model.variant } : {}) },
            })
            moved++
          } catch (err) {
            log.warn("the session was not moved to the models of the new folder", { error: (err as Error).message })
          }
        }
        cursor = page.cursor.next ?? undefined
      } while (cursor !== undefined)
      log.info("the sessions were moved to the models of the new folder", { moved, folder: folderId })
    }

    // ---- start refresh flow in the background; never block setup() ----
    if (codexModelsEndpoint === undefined && configured.length === 0) {
      log.warn("the listing is switched off (modelsCatalog=false) and the models option is empty: the provider has no models")
    }
    // The model of new sessions: registered before the first round, which offers the models. With the option `defaultModel`
    // off the plugin gives none, and nothing is registered.
    const defaultModelEnabled = o.defaultModel !== false
    const defaultModel = await createDefaultModel(ctx, providerID, log, { enabled: defaultModelEnabled })
    const kickRefresh = () =>
      manager
        .ensure()
        .then(async () => {
          // The sign-in is the token and its account: the folder of the
          // subscriptions is part of the record of the token, and the round
          // that has the token has the folder. An option `folderId` names
          // the folder without the account.
          takeTheAccount()
          // The usage is asked for first and is not waited for: the indicator
          // must not depend on how fast the model catalog answers.
          void refreshUsage()
          if (codexModelsEndpoint !== undefined && Date.now() - inventory.checkedAt > modelsCacheMs) {
            await refreshModels()
          }
          await ctx.provider.reload()
          await moveSessions()
          // The models are registered now: the model of new sessions follows them.
          await defaultModel.offer([...configured, ...inventory.models])
        })
        .catch((err: Error) => {
          // With `autologin` off the plugin makes no attempt by itself
          // without a sign-in: the periodic checks end there, and that is
          // the settled state, not a failure to report.
          if (err instanceof SignInStoppedError) return
          // The user stopped the sign-in (the window of the sign-in was
          // closed, or the user signed out): there is no token for that
          // reason, and nothing is broken.
          if (err instanceof TokenSourceError && err.cancelled) {
            log.info("the sign-in was stopped by the user; there is no token", { error: err.message })
            return
          }
          log.error("token refresh failed", { error: err.message })
          record({ step: "sign-in", code: "failed", fatal: true })
        })
    /**
     * `/yc-auth` brought a token that may belong to another account: the
     * quota of the previous one is not shown any more, and everything else
     * follows in the round that starts now, which takes the folder from the
     * account of the token. Nothing starts from the event `auth.succeeded`:
     * it is sent while the attempt still holds its lock, and a round started
     * then asks for a new token too early (see `force()` of the manager).
     * The promise of the round is returned: a caller that reports the new
     * account to the user waits for it (`switchFolderNow`), the others do not.
     */
    const followTheAccount = () => {
      forgetUsage()
      listed = undefined
      return kickRefresh()
    }
    /**
     * The first round. The manager knows the saved token from the start
     * (`initial`), so its state is right before the round; a record that is
     * not one to work with (`usable`) was not given to it, and the round
     * signs in anew.
     */
    const firstRefresh = kickRefresh()
    const firstRoundOver = () => {
      firstRoundDone = true
    }
    void firstRefresh.then(firstRoundOver, firstRoundOver)

    // `opencode run -m <provider>/<model>` looks the model up as soon as the
    // plugins are loaded. Until the first listing arrives the provider has no
    // models and the run fails with "Model unavailable". So setup() waits for
    // the first round: not when the browser login opens (that is the user's
    // part and may take minutes) and never for long, because a slow token
    // refresh or an unreachable API must not hold the application back. The
    // refresh itself always continues in the background.
    if (codexModelsEndpoint !== undefined) {
      let stopWaiting: ReturnType<typeof setTimeout> | undefined
      const limit = new Promise<void>((resolve) => {
        stopWaiting = setTimeout(resolve, FIRST_LISTING_WAIT_MS)
      })
      try {
        await Promise.race([firstRefresh, browserLogin, limit])
      } finally {
        clearTimeout(stopWaiting)
      }
    }

    // ---- the sign-in shared with the copies of the plugin in the other directories ----
    // The server of OpenCode keeps one copy of the plugin for every directory
    // it works with, and the copies share nothing but the storage. A copy that
    // changes the shared sign-in sends the event of the contract; every copy
    // of the same server receives it with its own subscription and reads the
    // storage right away. The timer stays for the copies that missed the event
    // (a copy that was not ready yet, or another server of OpenCode).
    /** The check that runs now, with everything it asks for afterwards; a change that comes meanwhile brings one more check. */
    let running: Promise<void> | undefined
    let queued = false
    const checkOtherWindows = (cause: "event" | "timer"): Promise<void> => {
      if (running) {
        queued = true
        return running
      }
      let tokenTaken: () => void = () => {}
      pendingCheck = new Promise<void>((resolve) => {
        tokenTaken = resolve
      })
      const check = (async () => {
        let elsewhere: Awaited<ReturnType<typeof manager.sync>>
        try {
          elsewhere = await manager.sync()
        } finally {
          // The state of the token is that of the storage now; what follows is asked for in the background.
          tokenTaken()
        }
        // The token is another one, or the same token with another folder: everything of its account is asked for anew.
        if (elsewhere === "adopted" || elsewhere === "account") {
          void followTheAccount()
          return
        }
        if (elsewhere === "signed-out") {
          // Nothing of the account that signed out in the other window is shown any more, and the provider
          // is given no token of it: `sync()` left the manager without one.
          forgetAccount()
          await ctx.provider.reload()
          void report("Signed out of Yandex AI Studio in another window of OpenCode. To sign in run /yc-auth.", "info")
          return
        }
      })()
      running = check
        .catch((err: Error) => void log.error("the check of the token shared with other windows failed", { error: err.message }))
        .then(() => {
          running = undefined
          if (!queued) return
          queued = false
          void checkOtherWindows(cause)
        })
      return running
    }

    // The subscription is the fast way. The name of the event is the one the
    // bus of OpenCode gives it: `rpc.<id of the contract>.<name>`.
    const subscription = new AbortController()
    void (async () => {
      try {
        for await (const _event of await ctx.event.subscribe({ types: [`rpc.${YandexAuth.id}.yandex-auth.changed`], signal: subscription.signal })) {
          log.debug("the shared sign-in changed in another copy of the plugin: the storage is read anew")
          // The change may be the folder chosen in the window of the sign-in: the copy that waits for it looks at once.
          choiceArrived?.()
          void checkOtherWindows("event")
        }
      } catch (err) {
        // After the unload the subscription is ended by the plugin itself.
        if (!subscription.signal.aborted) log.warn("the plugin does not learn at once of the sign-in changes in other directories", { error: (err as Error).message })
      }
    })()
    // The window of the sign-in was closed in some window of OpenCode (the
    // event is sent by the copy that wrote the stage, whatever directory it
    // serves): the sign-in this copy leads is cancelled. Like every copy,
    // this one reads the storage itself; the watch of the attempt (every
    // `SIGN_OUT_WATCH_MS`) stays for a copy that missed the event.
    void (async () => {
      try {
        for await (const _event of await ctx.event.subscribe({ types: [`rpc.${YandexAuth.id}.auth.stage`], signal: subscription.signal })) {
          const stage = await readStage()
          if (stage.stage === "closed" && stage.cancelled === true) manager.windowClosedElsewhere()
        }
      } catch (err) {
        // After the unload the subscription is ended by the plugin itself.
        if (!subscription.signal.aborted)
          log.warn("the plugin does not learn at once that the window of the sign-in was closed in another directory", { error: (err as Error).message })
      }
    })()

    // ---- a newer version of the plugin: the list of the plugins of OpenCode changed ----
    /**
     * Reads the state of the update anew and, when it differs from the state
     * told last, tells every interface part (`update.changed`): each asks
     * for the state itself, as after `yandex-auth.changed`. Nothing is read
     * or told with the option `updateCheck` off: there is nothing to show.
     *
     * The first read is told as well. It is not enough to compare with what
     * was read last: the interface part may ask `status` between two reads
     * and learn a state that the next read finds the same as the one before
     * it — then no event would come, and the hint would be missing until the
     * state changed again (found in the review of PR #92). An interface part
     * asked for the state when it started, so one more question costs little;
     * a missing hint costs the update.
     */
    let updateTold: string | undefined
    const updateChanged = async (): Promise<void> => {
      if (!updateCheck) return
      const next = await readUpdate()
      const told = JSON.stringify(next)
      // Nothing told yet differs from every state.
      if (told === updateTold) return
      updateTold = told
      log.info("the state of the update of the plugin", {
        state: next.state,
        ...(next.state === "available" || next.state === "updating" || next.state === "current" ? { version: next.version ?? "unknown" } : {}),
      })
      await rpc.events.emit("update.changed", {} as never).catch(() => {})
    }
    // The check of OpenCode runs after the `setup()` of the plugin: the first event of the bus comes before its result
    // (the list without the mark), the next one with it. The state is read now as well: a check that ended before the
    // subscription started is told from here, and the timer below is the way that works without the event.
    void updateChanged()
    void (async () => {
      try {
        for await (const _event of await ctx.event.subscribe({ types: ["plugin.updated"], signal: subscription.signal })) {
          await updateChanged()
        }
      } catch (err) {
        // After the unload the subscription is ended by the plugin itself.
        if (!subscription.signal.aborted)
          log.warn("the plugin does not learn at once that OpenCode changed the list of the plugins", { error: (err as Error).message })
      }
    })()

    // The timer is the way that always works, every two minutes:
    const windowTimer = setInterval(() => {
      void checkOtherWindows("timer")
      // And the state of the update, should the event of OpenCode have been missed.
      void updateChanged()
    }, 2 * 60_000)

    // ---- periodic check: refresh ahead of expiry, and stale model inventory ----
    const timer = setInterval(
      () => {
        if (manager.status().refreshing) return
        if (!manager.isValid() || Date.now() - inventory.checkedAt > modelsCacheMs) void kickRefresh()
      },
      refreshIntervalMs,
    )

    // ---- periodic usage snapshot: the quota changes while the application
    // runs, so the snapshot is fetched again and again and every fetch is sent
    // as an event, however old the cached one is ----
    const usageTimer =
      usageEndpoint === undefined ? undefined : setInterval(() => void refreshUsage(true), 5 * 60_000)

    // ---- the `User-Agent` of the requests to the models ----
    // OpenCode puts its own `User-Agent` on every request to a model and gives the finished request to this hook; the
    // header is changed in place, on the same request object (a replaced request is read back whole, body included).
    // The hook is asked for every provider: a session hook of the Promise API takes no provider filter.
    const userAgentHook = await ctx.session.hook("http.request", async (event) => {
      if (event.model.providerID !== providerID) return
      event.request.headers.set("user-agent", pluginUserAgent(ctx.app, event.request.headers.get("user-agent")))
    })

    // ---- 401 rescue + 429 rate-limit backoff ----
    const retryHook = await ctx.session.hook("retry", async (event) => {
      if (event.model.providerID !== providerID) return
      const message = event.error.message ?? ""
      const is401 = event.error.status === 401 || /401|unauthorized/i.test(message)
      const is429 = event.error.status === 429 || /429|rate.?limit/i.test(message)
      if (!is401 && !is429) return
      if (is429) {
        record({ step: "request", code: "http_429", httpStatus: 429, fatal: false })
        // Ask the usage endpoint when the window resets and sleep until then
        // (capped) instead of a blind exponential backoff. Await so the
        // delay uses the *fresh* reset_after_seconds, not the last snapshot.
        await refreshUsage(true)
        const snapshot = usage.snapshot
        const resetIn = snapshot?.resetAfterSeconds ?? 60
        const delay = Math.min(resetIn + 5, 15 * 60) * 1000
        log.warn("rate limit reached; retrying after the window resets", {
          primaryPercent: snapshot?.primaryPercent,
          secondaryPercent: snapshot?.secondaryPercent,
          retryInSeconds: Math.round(delay / 1000),
        })
        event.decision = { retry: true, delay }
        return
      }
      record({ step: "request", code: "http_401", httpStatus: 401, fatal: false })
      if (event.attempt >= 3) {
        log.warn("the request is not repeated: three attempts are over", { attempt: event.attempt })
        record({ step: "request", code: "attempts_exhausted", fatal: false })
        event.decision = { retry: false }
        return
      }
      try {
        // The request went with the token the provider was given, and the API
        // refused it: for the server it is revoked or past its time (another
        // window of OpenCode may have signed out or in meanwhile). The token
        // is replaced: by the one of the storage when another window made
        // one, otherwise by a new attempt, which joins the one that runs (it
        // may be the 5-minute sign-in).
        // With `autologin` off the plugin starts no new attempt without a
        // sign-in: the request is not retried, and the status line keeps the
        // advice to run `/yc-auth`.
        await manager.renew(providerToken ?? "")
        await ctx.provider.reload()
        log.debug("retry: the token is renewed, the request is repeated", { attempt: event.attempt })
        event.decision = { retry: true, delay: 500 }
      } catch (err) {
        event.decision = { retry: false }
        if (!(err instanceof SignInStoppedError)) {
          log.error("refresh during retry failed", { error: (err as Error).message })
          record({ step: "request", code: "renew_failed", fatal: false })
        }
      }
    })

    // ---- analytics: the events of the bus and of the tools (ANALYTICS.md) ----
    // Every copy of the plugin receives every event of the bus of the server, whatever directory the session is in;
    // the tracker sends the events of the sessions of the directory of this copy alone. The hooks of the tools come
    // to the copy of the session's directory alone, and name the tool, which the events of the bus do not.
    const analyticsSubscription = new AbortController()
    const analyticsHooks: { dispose(): Promise<void> }[] = []
    if (tracker !== undefined && queue !== undefined) {
      void readMcpServers()
      void (async () => {
        try {
          for await (const event of await ctx.event.subscribe({ types: [...ANALYTICS_BUS_TYPES], signal: analyticsSubscription.signal })) {
            const made = tracker.ingest(event)
            // The servers of MCP are read again at the beginning of every turn of this directory, which the tracker announces once (the event `session.execution.started` names no directory): a server configured meanwhile is told apart.
            if (made.some((event) => event.event_type === "opencode.turn_started")) void readMcpServers()
            for (const event of made) queue.push(event)
          }
        } catch (err) {
          // After the unload the subscription is ended by the plugin itself.
          if (!analyticsSubscription.signal.aborted) log.warn("the analytics does not learn of the turns", { error: (err as Error).message })
        }
      })()
      analyticsHooks.push(
        await ctx.tool.hook("execute.before", (event) => {
          tracker.toolBefore(event)
        }),
      )
      analyticsHooks.push(
        await ctx.tool.hook("execute.after", (event) => {
          for (const made of tracker.toolAfter(event)) queue.push(made)
        }),
      )
    }

    // ---- the actions behind the commands ----
    // Each action is done in one place, whoever asks for it: the command of
    // the server, which every client of the server has (`opencode run`, the
    // web application, and the terminal, where OpenCode runs such a command
    // inside a session), or the command palette of the terminal, where the
    // interface part asks for it by the methods `signIn` and `signOut` of the
    // contract. The action ends with its report; what is to be said on the
    // way is told at once (`tell`).
    const signInNow = async (tell: (text: string) => void): Promise<Report> => {
      log.info("a new token is asked for")
      const forced = manager.force()
      // The sign-in may be waited for in another window of OpenCode: the
      // lock of the refresh is held there, and this action waits for the
      // end of that sign-in. It is said at once: otherwise the command
      // looks like one that does nothing.
      await Promise.race([forced.catch(() => {}), new Promise<void>((resolve) => setTimeout(resolve, 500))])
      if (manager.isWaitingForAnother()) {
        tell("Yandex AI Studio: another window of OpenCode is signing in. Finish the sign-in in the browser, if it is open there.")
      }
      try {
        const state = await forced
        void followTheAccount()
        await ctx.provider.reload()
        return {
          text: `Signed in to Yandex AI Studio: the token is valid until ${new Date(state.expiresAt).toLocaleString()}`,
          variant: "success",
        }
      } catch (err) {
        // The user closed the window of the sign-in (the browser, or the
        // window where the account of the token was waited for): nothing is
        // broken, and the command is the way to try again.
        if (err instanceof TokenSourceError && err.cancelled) {
          return { text: "The sign-in was cancelled. To sign in run /yc-auth.", variant: "warning" }
        }
        // A reason of the OAuth sign-in starts with the name of the service, and the sentence names it already.
        const reason = (err as Error).message.replace(/^Yandex AI Studio: /, "")
        record({ step: "sign-in", code: "failed", fatal: manager.held() === undefined })
        return { text: `Could not sign in to Yandex AI Studio: ${reason}`, variant: "error" }
      }
    }
    const signOutNow = async (): Promise<Report> => {
      log.info("a sign-out is asked for")
      try {
        const result = await manager.signOut()
        forgetAccount()
        await ctx.provider.reload()
        const again = "To sign in again run /yc-auth."
        if (result.problems.length === 0) {
          return { text: `Signed out of Yandex AI Studio: its tokens are revoked. ${again}`, variant: "success" }
        }
        // What the server did not revoke is no secret of the report: the log has the reasons.
        return {
          text: `Signed out of Yandex AI Studio, but its tokens could not all be revoked: they end by themselves. ${again}`,
          variant: "warning",
        }
      } catch (err) {
        return { text: `Could not sign out of Yandex AI Studio: ${(err as Error).message}`, variant: "error" }
      }
    }
    const actions: Record<"signIn" | "signOut", (tell: (text: string) => void) => Promise<Report>> = {
      signIn: signInNow,
      signOut: signOutNow,
    }

    // ---- the choice of a folder ----
    /**
     * The user chose a folder in the window of the sign-in (the method
     * `choose`, from whatever window of OpenCode). The stage `choose` is
     * the one that offers the folders, so the choice is kept in the
     * storage for the copy whose sign-in waits for it — in this server of
     * OpenCode or in another — and every copy of this server is told at
     * once by the event of the contract. Answers whether the folder is one
     * of those the window offers.
     */
    const chooseInSignIn = async (folderId: string): Promise<ChoiceTaken> => {
      const stage = await readStage()
      if (stage.stage !== "choose") {
        log.warn("a folder was chosen while the window of the sign-in offers none", { folder: folderId })
        return { accepted: false, reason: "the sign-in is not choosing a folder any more" }
      }
      if (!stage.folders.some((folder) => folder.id === folderId)) {
        log.warn("a folder was chosen that the window of the sign-in does not offer", { folder: folderId })
        return { accepted: false, reason: "the folder is not among those the sign-in offers" }
      }
      await ctx.storage.set(FOLDER_CHOICE_KEY, { at: Date.now(), folderId } as unknown as Parameters<typeof ctx.storage.set>[1])
      log.info("the user chose the folder of the account in the window of the sign-in", { folder: folderId })
      void announceChanged()
      return { accepted: true }
    }
    /**
     * The subscriptions of the token for the window of
     * `/yc-switch-folder`: those of the last ask with the same token, or a
     * new ask. A failure is kept with them, for the reason the window
     * shows; the next ask tries again.
     */
    const subscriptionsOf = async (token: string): Promise<readonly UserSubscription[] | undefined> => {
      if (listed?.token === token) return listed.subs
      try {
        const subs = await fetchSubscriptions(subscriptionsEndpoint, token, { log, userAgent })
        listed = { token, subs }
        return subs
      } catch (err) {
        record({ step: "subscriptions", code: "failed", httpStatus: httpStatusOf(err), fatal: false })
        listed = { token, subs: undefined, error: (err as Error).message }
        return undefined
      }
    }
    /**
     * The quota of every folder of the account, for the window that offers
     * the folders (the method `folders`): asked of AI Studio with the same
     * token, the folder in the `x-folder-id` header, all the folders at
     * once — at most `NAMES_TIMEOUT_MS` in total, the limit the window keeps
     * for the names. A quota that did not come is `null`, and the window
     * shows nothing for it; `request` writes the failure to the log. Nothing
     * is asked when the quota is switched off (`quota: false`).
     */
    const quotasOf = async (token: string, folders: readonly FolderChoice[]): Promise<readonly (UsageSnapshot | null)[]> => {
      if (usageEndpoint === undefined) return folders.map(() => null)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), NAMES_TIMEOUT_MS)
      try {
        return await Promise.all(
          folders.map(async (folder) => {
            try {
              // The answer goes to the interface part whole: a field without a value is left out (see `withoutEmpty`).
              return withoutEmpty(await fetchCodexUsage(usageEndpoint, token, { folderId: folder.id, log, userAgent, signal: controller.signal }))
            } catch {
              return null
            }
          }),
        )
      } finally {
        clearTimeout(timer)
      }
    }
    /**
     * The folders of the account of the token, for the window of
     * `/yc-switch-folder` (the method `folders`): one per folder, each with
     * whether it is the one the plugin works with now. With `names` the
     * answer waits for the names from Yandex Cloud and for the quota of
     * every folder, at most a few seconds; without them it comes at once.
     * The reason when there are no folders to offer: the option `folderId`
     * names the folder, there is no token, or the subscriptions did not
     * answer or gave no folder.
     */
    const offeredFolders = async (names: boolean): Promise<FolderList> => {
      if (o.folderId) return { folders: [], reason: "The option folderId names the folder Yandex AI Studio works with. Remove the option to choose a folder here." }
      const token = manager.held()
      if (token === undefined) return { folders: [], reason: "Sign in to Yandex AI Studio first: run /yc-auth." }
      const subs = await subscriptionsOf(token)
      if (subs === undefined) return { folders: [], reason: `The subscriptions did not answer: ${listed?.error ?? "unknown error"}.` }
      const folders = [...new Map(subs.filter((s) => s.folderId).map((s) => [s.folderId, s] as const)).values()]
      if (folders.length === 0) return { folders: [], reason: `${NO_FOLDER}.` }
      const current = manager.account()?.folderId
      const offered = folders.map((s) => ({ id: s.folderId, cloudId: s.cloudId }))
      // The names and the quotas are asked side by side: the window waits for both as long as for one.
      const [named, quotas] = await Promise.all([names ? namesOf(token, offered) : offered, names ? quotasOf(token, offered) : undefined])
      return {
        folders: named.map((folder, i) => withoutEmpty({ ...folder, current: folder.id === current, ...(quotas ? { usage: quotas[i] ?? null } : {}) })),
      }
    }
    /**
     * The action of `/yc-switch-folder` (the method `chooseFolder`): the
     * record of the token gets the chosen folder with its subscription,
     * under the lock of the refresh; every other window of OpenCode follows
     * by the event of the contract, as after a sign-in of another account.
     * The report goes to the window that asked, and no event repeats it.
     */
    const switchFolderNow = async (chosen: string): Promise<Report> => {
      log.info("a switch of the folder is asked for", { folder: chosen })
      if (o.folderId) {
        return { text: "The option folderId names the folder Yandex AI Studio works with. Remove the option to choose a folder in OpenCode.", variant: "warning" }
      }
      const token = manager.held()
      if (token === undefined) return { text: "Sign in to Yandex AI Studio first: run /yc-auth.", variant: "warning" }
      const subs = await subscriptionsOf(token)
      const sub = subs?.find((s) => s.folderId === chosen)
      if (sub === undefined) {
        return {
          text:
            subs === undefined
              ? `Could not switch the folder: the subscriptions did not answer: ${listed?.error ?? "unknown error"}.`
              : "Could not switch the folder: the account has no such folder.",
          variant: "error",
        }
      }
      if (folderSource === "subscriptions" && folderId === sub.folderId) return { text: `Yandex AI Studio works with the folder ${sub.folderId} already.`, variant: "info" }
      const switched = await manager.switchAccount({ folderId: sub.folderId, subscription: sub.raw })
      if (!switched) {
        return { text: "Yandex AI Studio is signing in or refreshing its token in another window of OpenCode: try again in a moment.", variant: "warning" }
      }
      takeTheAccount()
      // The round that starts now brings the models of the folder, moves the sessions to them and gives the agents
      // the model of new sessions: the command answers when it is over. Answered before, it let a session start
      // right after the report on a model the provider no longer offered — the listing of the new folder was not
      // loaded yet — and the step failed before any request (seen on a loaded runner with OpenCode 2.7.0).
      await followTheAccount()
      return { text: `Yandex AI Studio now works with the folder ${sub.folderId} (${sub.cloudId}).`, variant: "success" }
    }

    // Everything the methods need is declared: a method called before this moment was waiting for it (`setupOver`).
    endSetup()

    // ---- the commands of the server ----
    // They are the actions of the table (`src/commands.ts`). The windows of
    // the plugin (`/yc-debug`, `/yc-usage`) are commands of the interface part
    // alone: a name belongs to one part, or OpenCode lists it twice.
    await ctx.command.transform((editor) => {
      for (const command of pluginCommands()) {
        if (command.run.kind !== "action") continue
        const action = actions[command.run.method]
        editor.add({
          name: command.name,
          description: command.description,
          execute: async () => {
            const told = await action((text) => void report(text, "info"))
            await report(told.text, told.variant)
          },
        })
      }
    })

    return async () => {
      clearInterval(timer)
      if (usageTimer !== undefined) clearInterval(usageTimer)
      clearInterval(windowTimer)
      subscription.abort()
      analyticsSubscription.abort()
      for (const hook of analyticsHooks) void hook.dispose()
      void retryHook.dispose()
      void userAgentHook.dispose()
      if (queue !== undefined) {
        // The events that are gathered are sent now; OpenCode gives the unload about three seconds, so the queue waits for two of them at most.
        queue.dispose()
        await queue.flush()
        // What could not be sent in that time is dropped and counted so; the record of the copy is complete with it.
        queue.abandon()
        // The counters of what became of the events are saved after the sending; the process may end with the unload, so the save is waited for. The record stays in the storage: the next copy of this directory takes its count over, and the records of a process that is over are removed by the next copy that starts.
        await countersSaved
      }
      log.info("plugin unloaded")
      // The lines that wait are written before the log is closed.
      void log.dispose()
    }
  },
})
