import { Model, Plugin, Provider } from "@opencode/plugin"
import { execFile } from "node:child_process"
import { chooseAuthMethod } from "./auth-method.js"
import { pluginCommands } from "./commands.js"
import { createLogger, type Logger } from "./log.js"
import { fetchCodexModels, fetchCodexUsage, fetchSubscriptions, ApiHttpError, type CodexCatalogModel, type CodexUsage, type UserSubscription } from "./models.js"
import { providerIdOf, type Report, type UsageRefresh, withoutEmpty, YandexAuth } from "./rpc.js"
import { nextStage, readSignInStage, sameSignInStage, waitedFor, withoutTime, type SignInStage, type SignInStep } from "./signin-stage.js"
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
import { cleanYcEnv, DEFAULT_QUIET_TIMEOUT_MS } from "./token-yc.js"

/**
 * Plugin options (object form in opencode.jsonc `plugins` array).
 */
export interface Options {
  /** `yc` config profile used by `yc iam create-token --profile <name>`. */
  profile?: string
  /** Base URL of the OpenAI-compatible API. */
  baseURL?: string
  /** Provider id and display name inside OpenCode. */
  providerID?: string
  providerName?: string
  /** Yandex Cloud folder id; sent as `OpenAI-Project` header (required for user IAM tokens). */
  folderId?: string
  /** Path to the `yc` binary (default: `yc` from PATH). */
  ycBin?: string
  /**
   * Model catalog endpoint (`GET /v1/models-codex`, folder via `x-folder-id`).
   * `null` disables the listing; the `models` option is then used as-is.
   */
  codexModelsEndpoint?: string | null
  /** How long a fetched model list stays valid. */
  modelsCacheMs?: number
  /** Subscription usage/rate-limit endpoint (`GET /api/codex/usage`). `null` disables quota tracking. */
  usageEndpoint?: string | null
  /**
   * User subscriptions endpoint (`GET /v1/subscriptions`, Bearer IAM token).
   * Used to auto-discover the folder when `folderId` is not configured:
   * the first active subscription wins (same as the Codex client).
   * `null` disables the discovery.
   */
  subscriptionsEndpoint?: string | null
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
  quietTimeoutMs?: number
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
   * How the plugin gets its token (default: `yc`): `yc` asks the Yandex
   * Cloud CLI, `oauth` signs in through the browser.
   */
  authMethod?: "yc" | "oauth"
  /**
   * Address of the sign-in server for `authMethod: "oauth"`. Without it the
   * real server is used; tests and the demonstration copy name a fake one.
   */
  oauthBaseURL?: string
  /** Address of the API of IAM for `authMethod: "oauth"`. Without it the real one is used. */
  iamBaseURL?: string
  /**
   * Port of the listener that waits for the browser after the OAuth sign-in
   * (default `1455`, the only port the real sign-in server returns to). `0`
   * asks the system for a free port: for a fake sign-in server, when several
   * tests or copies run at a time.
   */
  oauthCallbackPort?: number
}

const DEFAULT_BASE_URL = "https://apps.ai.api.cloud.yandex.net/v1"
const DEFAULT_MODELS_CACHE_MS = 10 * 60 * 1000
/** How long setup() may wait for the first model listing (see kickRefresh). */
const FIRST_LISTING_WAIT_MS = 5_000
/** The account of the token names no folder: the sign-in cannot be completed with it. */
const NO_FOLDER = "The account has no subscription with a folder: the models will not load without one"
const NO_FOLDER_ADVICE = "Set folderId in the plugin options, or sign in with another account (the /yc-auth command)."

const STORAGE_KEY = "iam-token"
/** What the previous version kept apart from the token: what the subscriptions answered. Nothing reads it any more; it is removed at the start. */
const OLD_ACCOUNT_KEY = "token-account"
/**
 * The marks that the windows of OpenCode leave each other, in ms and with
 * the way of signing in they were made in. A window takes a mark into
 * account only when it was running at the time: one that started later (a
 * new start of OpenCode) signs in by itself again.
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
type Mark = { at: number; method: "yc" | "oauth" }
type FailedSignInMark = Mark & { browser: boolean; cancelled?: boolean; browserSignIns?: number; step?: "account"; pid?: number }
/** Reads a mark of the storage; one made in another way of signing in is not this plugin's business. */
const ownMark = <T extends Mark>(mark: T | undefined, method: "yc" | "oauth"): T | undefined => (mark?.method === method ? mark : undefined)

/**
 * The name of every option the plugin reads. The window of `/yc-debug` uses
 * the list to tell the keys that are set in the config but are not read by
 * this version: a misspelt name, or an option that was removed. The type
 * check fails to compile when an option is added to `Options` without
 * being named here, or is named here without being an option.
 */
export const OPTION_NAMES = [
  "profile",
  "baseURL",
  "providerID",
  "providerName",
  "folderId",
  "ycBin",
  "codexModelsEndpoint",
  "modelsCacheMs",
  "usageEndpoint",
  "subscriptionsEndpoint",
  "yandexCloudEndpoint",
  "models",
  "refreshIntervalMs",
  "quietTimeoutMs",
  "interactiveTimeoutMs",
  "tokenTtlMs",
  "safetyMs",
  "autologin",
  "authMethod",
  "oauthBaseURL",
  "iamBaseURL",
  "oauthCallbackPort",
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
 * folder may still be unknown at startup (`yc` and the subscriptions are asked
 * in the background): then the list is used and dropped later if the folder
 * turns out to be another one.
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

/**
 * folderId precedence: plugin option → `yc config get folder-id --profile`.
 * The OpenAI-compatible API requires it (OpenAI-Project header) for user IAM
 * tokens; warns when neither source provides one.
 */
async function resolveFolderId(log: Logger, o: Options, profile: string | undefined, ycBin: string): Promise<string | undefined> {
  if (o.folderId) return o.folderId
  const args = profile === undefined ? ["config", "get", "folder-id"] : ["config", "get", "folder-id", "--profile", profile]
  log.debug("asking yc for the folder", { command: `${ycBin} ${args.join(" ")}` })
  try {
    const out = await new Promise<string>((resolve, reject) => {
      execFile(
        ycBin,
        args,
        { timeout: 5_000, env: cleanYcEnv(process.env) },
        (err, stdout) => (err ? reject(err) : resolve(stdout)),
      )
    })
    const folderId = out.trim()
    if (folderId) {
      log.info("folder-id taken from the yc profile", { profile: profile ?? "(active)" })
      return folderId
    }
  } catch (err) {
    // Profiles without folder-id (pure federation auth) are normal; the
    // subscriptions API may still discover the folder once a token exists.
    log.debug("yc did not tell the folder", { command: `${ycBin} ${args.join(" ")}`, error: (err as Error).message })
  }
  return undefined
}

/** The key of the storage of the plugin under which the OAuth sign-in keeps its refresh token. */
const OAUTH_KEY = "oauth-sign-in"

/**
 * The source of tokens of the OAuth sign-in, made from the options and the
 * storage of the plugin. When an option of the sign-in cannot be used, or
 * the key of the sign-in cannot be read, the result is a source that says
 * so on every attempt and asks the user for nothing until it is fixed.
 */
async function oauthSourceFromOptions(
  o: Options,
  storage: Plugin.Context["storage"],
  log: Logger,
): Promise<TokenSource> {
  const unusable = (error: Error, key: TokenSourceDetails["key"]): TokenSource => {
    log.error("the oauth sign-in cannot work", { error: error.message })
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
  id: "yandex-ai-studio",
  async setup(ctx) {
    // The messages of the plugin go to its own log file, never to the console
    // (see src/log.ts). It is made first: everything below may need it.
    const log = createLogger()
    log.info("plugin loaded", { level: log.level })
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
    // The way to sign in. A value this version does not know is not taken:
    // the plugin signs in with yc, and the log says why.
    const auth = chooseAuthMethod(o.authMethod)
    if (auth.problem !== undefined) log.warn("the option authMethod is not understood; signing in with yc", { error: auth.problem })
    const effectiveAuthMethod = auth.method
    log.info("the way to sign in is chosen", { method: effectiveAuthMethod })
    // A new start of OpenCode begins the count of the browser sign-ins
    // again. The record of the count keeps the process that made it: one of
    // another process belongs to a start that is over.
    const failedSignIn = (await ctx.storage.get(FAILED_SIGN_IN_KEY)) as FailedSignInMark | undefined
    if (failedSignIn !== undefined && failedSignIn.pid !== process.pid) await ctx.storage.remove(FAILED_SIGN_IN_KEY)
    // The previous version kept what the subscriptions answered apart from the token; it is part of the record of the token now.
    await ctx.storage.remove(OLD_ACCOUNT_KEY).catch(() => {})
    // No `--profile` arg unless the option is set: yc then uses its own
    // active profile instead of a fabricated "default".
    const profile = o.profile
    const providerID = Provider.ID.make(providerIdOf(o))
    const baseURL = o.baseURL ?? DEFAULT_BASE_URL
    const refreshIntervalMs = o.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS
    const ycBin = o.ycBin ?? "yc"
    // The source of tokens of the OAuth sign-in is made only when the option
    // asks for it: the key of the sign-in is not made otherwise.
    const oauth = effectiveAuthMethod === "oauth" ? await oauthSourceFromOptions(o, ctx.storage, log) : undefined

    // The folder comes from the option, the `yc` profile or the subscriptions
    // API. `yc` may take seconds, and the provider must not wait for it: the
    // provider is registered now and re-registered once `yc` has answered.
    let folderId = o.folderId
    /** Where the folder came from, for the `/yc-debug` window. */
    let folderSource: "option" | "yc" | "subscriptions" | undefined = o.folderId ? "option" : undefined
    /** The subscription the folder was taken from, with every field of the answer; for the debug window. */
    let selectedSubscription: Readonly<Record<string, string>> | undefined
    // With the OAuth sign-in `yc` is not asked: the folder comes from an option or from the subscriptions.
    const folderFromYc = o.folderId || oauth !== undefined ? undefined : resolveFolderId(log, o, profile, ycBin)
    /** What the profile of `yc` named, once it answered: the folder is known without the account of the token then. */
    let profileFolder: string | undefined
    if (folderFromYc !== undefined) void folderFromYc.then((folder) => (profileFolder = folder), () => {})

    const subscriptionsEndpoint =
      o.subscriptionsEndpoint === null
        ? undefined
        : o.subscriptionsEndpoint ?? `${baseURL.replace(/\/+$/, "")}/subscriptions`
    // Yandex Cloud is asked for the names of the folder and of its cloud; only the window of `/yc-debug` shows them.
    const yandexCloud =
      o.yandexCloudEndpoint === null
        ? undefined
        : createYandexCloud({ endpoint: o.yandexCloudEndpoint ?? DEFAULT_YANDEX_CLOUD_ENDPOINT, log })
    const resourceManager = yandexCloud === undefined ? undefined : createResourceManager(yandexCloud, log)

    // ---- RPC contract: auth events for the TUI part ----
    /** True once the first round is over: the folder is looked for in the
     * profile of `yc` and then in the subscriptions, so before that "no
     * folder" does not mean "not found". */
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
     * The stage of the window of the sign-in as the storage holds it (see
     * `src/signin-stage.ts`). A record of another way of signing in belongs
     * to another plugin, and no record is the closed window.
     */
    const readStage = async (): Promise<SignInStage> =>
      readSignInStage(await ctx.storage.get(SIGN_IN_WINDOW_KEY), effectiveAuthMethod) ?? { stage: "closed", method: effectiveAuthMethod }
    /**
     * What happened to the sign-in (`step`) is applied to the stage the
     * storage holds now, and a change is told to every window of OpenCode
     * by the event `auth.stage`. The answer is the stage afterwards.
     */
    /** What the log says of a stage of the window of the sign-in. */
    const stageFields = (stage: SignInStage) => ({
      stage: stage.stage,
      method: stage.method,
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
          await applyStep({ kind: "closed", method: effectiveAuthMethod })
        })
        .catch((err: Error) => {
          log.warn("the window of the sign-in left open by a sign-in that is over was not closed", { error: err.message })
          return false
        }))
    const rpc = await ctx.rpc.register(YandexAuth, {
      status: async () => {
        await pendingCheck
        const s = manager.status()
        // The id of the provider goes with the state: the interface part is not told the options of the plugin.
        return withoutEmpty({ state: manager.phase(), method: effectiveAuthMethod, expiresAt: s.expiresAt, providerID })
      },
      /** The stage of the window of the sign-in: the same in every window of OpenCode. The moment of writing stays in the storage. A window left open by a sign-in that is over is closed first. */
      stage: async () => {
        await closeAbandonedWindow()
        return withoutTime(await readStage())
      },
      /**
       * The user closed the window of the sign-in in some window of OpenCode.
       * The stage is shared, so the window closes everywhere, and the copy
       * whose browser is open for the sign-in learns of it and cancels the
       * sign-in: the method may be answered by any copy of the plugin.
       */
      close: async () => applyStep({ kind: "closed", method: effectiveAuthMethod }),
      /**
       * The actions of the commands of the server (`/yc-auth`, `/yc-signout`)
       * for the command palette of the terminal: the interface part asks for
       * them, and no session is opened. The answer is the report of the
       * command, for the window that asked. The events of the attempt reach
       * every window alike.
       */
      signIn: () => signInNow((text) => void report(text, "info")),
      signOut: () => signOutNow(),
      usage: async () => usage.snapshot ?? null,
      /** Asks the API for the quota right now, for the window of `/yc-usage`. */
      refreshUsage: async (): Promise<UsageRefresh> => {
        await refreshUsage(true)
        const snapshot = usage.snapshot
        if (snapshot !== undefined) return { usage: withoutEmpty({ ...snapshot, checkedAt: usage.checkedAt }), error: null }
        // Why there is no snapshot, when the plugin knows.
        return { usage: null, error: `Could not get the usage data: ${usageMissing() ?? NO_TOKEN_TO_ASK_WITH}` }
      },
      debug: async () => {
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
        return {
          // The options of this version that are set. The keys that are not
          // read stand apart, so that they are not taken for working options.
          options: Object.fromEntries(Object.entries(o).filter(([name, value]) => value !== undefined && OPTION_NAMES.includes(name as never))),
          ...(unknownOptions.length > 0 ? { unknownOptions } : {}),
          // The folder is the one thing here that is not an option: the plugin
          // finds it in the profile of `yc` or in the subscriptions.
          subscription: {
            folder:
              folderId === undefined || folderSource === undefined
                ? null
                : { id: folderId, source: folderSource, ...(names.folderName !== undefined ? { name: names.folderName } : {}) },
            ...(cloudId !== undefined ? { cloudId } : {}),
            ...(names.cloudName !== undefined ? { cloudName: names.cloudName } : {}),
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
            method: effectiveAuthMethod,
            // The stage of the window of the sign-in is read from the storage here, as at every event: it is shared by every window of OpenCode.
            window: (await readStage()).stage,
            browserSignIns,
            // What the OAuth sign-in keeps; `yc` has nothing of the kind.
            // What the OAuth sign-in keeps is read from the storage here, as at every attempt: the source keeps no memory of it.
            ...(oauth === undefined ? {} : withoutEmpty(await manager.details())),
          },
          models: {
            total: configured.length + inventory.models.length,
            configured: configured.length,
            remote: inventory.models.length,
            fromSavedList: inventory.saved === true,
            ...(inventory.checkedAt > 0 ? { remoteCheckedAt: inventory.checkedAt } : {}),
          },
          usage: usage.snapshot ?? null,
          // Why there is no quota, when the plugin knows it (see `usageMissing`).
          ...(usageError !== undefined ? { usageError } : {}),
          // Where the messages of the plugin go, and how many of them were lost.
          log: { file: log.file, level: log.level, ...(log.failures() > 0 ? { failures: log.failures() } : {}) },
        }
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

    // Resolves as soon as `yc` opens the browser: waiting for a login is not
    // the application's business (see the wait for the first listing below).
    let announceLogin: (() => void) | undefined
    const browserLogin = new Promise<void>((resolve) => {
      announceLogin = resolve
    })

    // ---- token manager: single-flight refresh around `yc iam create-token` ----
    // The transform is replayed synchronously on every reload(); it must read
    // the *current* token from the manager, so after a successful refresh we
    // call ctx.provider.reload() to re-register with the fresh apiKey.
    /**
     * The token of the storage, when it was made the way this plugin signs
     * in. A token of `yc` is not a token of the OAuth sign-in, whatever
     * account made it: the account of the token decides the folder, the
     * models and the quota, and they must not be mixed. A record without the
     * way is one of an older version of the plugin, and is not taken either.
     */
    const ofThisWay = (state: TokenState | undefined): TokenState | undefined =>
      state !== undefined && state.method === effectiveAuthMethod ? state : undefined
    /**
     * Whether the account of the token is what names the folder: no option
     * `folderId`, and no folder in the profile of `yc` (with the OAuth
     * sign-in `yc` is not asked). Until the profile has answered it is
     * assumed: a record is taken only when it is complete for sure. The
     * option is asked as everywhere in the plugin — by its truth: `null`
     * and an empty string are a value that is not set.
     */
    const accountNeeded = () => !o.folderId && profileFolder === undefined
    const stored = (await ctx.storage.get(STORAGE_KEY)) as TokenState | undefined
    if (stored !== undefined && ofThisWay(stored) === undefined) {
      log.info("the saved token was made another way and is not taken", { saved: stored.method ?? "unknown", method: effectiveAuthMethod })
    }
    /**
     * The record of the token as the storage holds it now, with the way of
     * this plugin. A sign-in is a token and its account: a record without
     * the account, from where the account is what names the folder, is the
     * record of an older version, and is not taken — the plugin signs in
     * anew, quietly while `yc` has a session. The plugin keeps no memory of
     * the record: the token in memory is the one of the manager (`held()`),
     * which reads the storage at every attempt and at every `sync()`.
     */
    const incomplete = (state: TokenState) => state.account === undefined && accountNeeded()
    const readStored = async () => {
      const state = ofThisWay((await ctx.storage.get(STORAGE_KEY)) as TokenState | undefined)
      if (state !== undefined && incomplete(state)) {
        log.info("the saved token has no account of its own and is not taken: the sign-in is made anew")
        return undefined
      }
      return state
    }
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
     * The marks the copies of the plugin leave each other in the storage,
     * with the way of this plugin. The one place that reads them: the token
     * manager through its host (`marks`), and the report of the `debug`
     * method for the count of the browser sign-ins.
     */
    const readMarks = async () => {
      const [signedOut, failed, window] = await Promise.all([
        ctx.storage.get(SIGN_OUT_KEY) as Promise<Mark | undefined>,
        ctx.storage.get(FAILED_SIGN_IN_KEY) as Promise<FailedSignInMark | undefined>,
        ctx.storage.get(SIGN_IN_WINDOW_KEY),
      ])
      const own = ownMark(failed, effectiveAuthMethod)
      // The stage of the window of the sign-in, for the copy whose browser is open for it.
      const stage = readSignInStage(window, effectiveAuthMethod)
      return {
        ...(ownMark(signedOut, effectiveAuthMethod) !== undefined ? { signedOutAt: signedOut!.at } : {}),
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
      }
    }
    const manager = new TokenManager(
      {
        // With the OAuth sign-in the source is given and `yc` is not used.
        ...(oauth === undefined ? { profile, ycBin, quietTimeoutMs: o.quietTimeoutMs } : { source: oauth }),
        interactiveTimeoutMs: o.interactiveTimeoutMs,
        tokenTtlMs: o.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS,
        safetyMs: o.safetyMs ?? DEFAULT_SAFETY_MS,
        // The manager knows the saved token from the start, not from the first
        // refresh: the state of the token must be right meanwhile. Whether
        // the record is one to work with — it has the account of the token
        // where the account names the folder — is for the first refresh to
        // say: it reads the storage once the profile of `yc` has answered
        // (`readStored`), and signs in anew when the record is incomplete.
        initial: ofThisWay(stored),
        autologin: o.autologin,
      },
      {
        load: readStored,
        save: async (state) => {
          // One record for the sign-in: the token and the account of it, written together under the lock of the refresh, or not at all.
          const record: TokenState = { ...state, method: effectiveAuthMethod }
          await ctx.storage.set(STORAGE_KEY, record as unknown as Parameters<typeof ctx.storage.set>[1])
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
          await ctx.storage.set(SIGN_OUT_KEY, { at: Date.now(), method: effectiveAuthMethod } as unknown as Parameters<typeof ctx.storage.set>[1])
          await ctx.storage.remove(STORAGE_KEY)
          // The sign-out begins the count of the browser sign-ins again, like a sign-in does.
          await ctx.storage.remove(FAILED_SIGN_IN_KEY)
          void announceChanged()
        },
        marks: readMarks,
        attemptFailed: async (browser, cancelled, step) => {
          // The count is read and written in one place: the caller holds the
          // refresh lock, so no other copy writes the record meanwhile.
          const own = ownMark((await ctx.storage.get(FAILED_SIGN_IN_KEY)) as FailedSignInMark | undefined, effectiveAuthMethod)
          const browserSignIns = (own?.browserSignIns ?? 0) + (browser ? 1 : 0)
          await ctx.storage.set(FAILED_SIGN_IN_KEY, {
            at: Date.now(),
            browser,
            ...(cancelled ? { cancelled: true } : {}),
            ...(step !== undefined ? { step } : {}),
            browserSignIns,
            pid: process.pid,
            method: effectiveAuthMethod,
          } as unknown as Parameters<typeof ctx.storage.set>[1])
          void announceChanged()
          return browserSignIns
        },
        attemptsForgotten: async () => {
          await ctx.storage.remove(FAILED_SIGN_IN_KEY)
          void announceChanged()
        },
        stageSeen: () => announceStage("the window of the sign-in changed its stage in another server of OpenCode"),
        account: async (token, signal) => {
          // The folder is known without the account: the option, or the profile of `yc` once it has answered.
          if (o.folderId) return undefined
          if (folderFromYc !== undefined) {
            const fromYc = await folderFromYc
            if (fromYc !== undefined) {
              if (folderId !== fromYc) adoptFolder(fromYc, "yc")
              return undefined
            }
          }
          const final = (detail: string) => new TokenSourceError(`Yandex AI Studio: ${detail}. ${NO_FOLDER_ADVICE}`, false, detail)
          if (subscriptionsEndpoint === undefined) throw final("No folder is set, and the subscriptions are switched off (subscriptionsEndpoint: null), so there is none to work with")
          let subs: readonly UserSubscription[]
          try {
            subs = await fetchSubscriptions(subscriptionsEndpoint, token, { log, signal })
          } catch (err) {
            signal.throwIfAborted()
            // An answer that may pass (5xx, 429, a network that is down) is asked again by the manager; any other answer is final.
            const again = !(err instanceof ApiHttpError) || err.status >= 500 || err.status === 429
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
          const first = subs.find((s) => s.folderId)
          if (first === undefined) throw final(NO_FOLDER)
          if (subs.length > 1) {
            log.warn("the user has several active subscriptions; the first one is taken, set folderId if another one is needed", { subscriptions: subs.length })
          }
          log.info("folder-id from the subscription", { folder: first.folderId, tariff: first.tariffId ?? "?" })
          return { folderId: first.folderId, subscription: first.raw }
        },
        emit: async (event) => {
          try {
            // Public auth.stage / auth.succeeded / auth.failed events.
            // The contract (`additionalProperties: false`) allows only the
            // event's own fields, so the lifecycle discriminator is not sent.
            // A field without a value is not sent either: without the option
            // `profile` it is `undefined`, and the contract wants a string.
            // OpenCode rejects such an event whole, and the interface part
            // would never learn that the browser is waiting or that the
            // sign-in failed.
            log.debug("event emitted to the interface part", { event: event.type })
            const { type: name, ...rest } = event
            const payload = withoutEmpty(rest)
            const method = effectiveAuthMethod
            // The window of the sign-in follows the stage in the storage
            // (see `src/signin-stage.ts`): the stage is written before the
            // event that tells of the same moment, so every window shows
            // the stage the event speaks of.
            if (name === "auth.waiting") {
              announceLogin?.()
              // Not an event of the contract: the window of the sign-in follows the stage, which is announced instead.
              await applyStep({
                kind: "browser",
                method,
                timeoutMs: event.timeoutMs,
                ...(event.profile !== undefined ? { profile: event.profile } : {}),
              })
              return
            }
            if (name === "account.waiting") {
              await applyStep({ kind: "account", method })
              return
            }
            if (name === "account.retry") {
              // The window opens with the reason where it was closed: the request is asked again until the user closes it.
              await applyStep({ kind: "retry", method, reason: event.reason })
              return
            }
            if (name === "auth.succeeded") {
              await applyStep({ kind: "done", method })
            } else if (name === "auth.failed") {
              // A failure that leaves a token that can be used (a quiet
              // refresh that failed) is no failure for the window: there is
              // a sign-in.
              await applyStep(
                event.cancelled || manager.isValid()
                  ? { kind: "done", method }
                  : { kind: "failed", method, reason: event.reason, timedOut: event.timedOut, cancelled: false },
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

    // ---- provider registration ----

    const codexModelsEndpoint =
      o.codexModelsEndpoint === null
        ? undefined
        : o.codexModelsEndpoint ?? `${baseURL.replace(/\/+$/, "")}/models-codex`
    const modelsCacheMs = o.modelsCacheMs ?? DEFAULT_MODELS_CACHE_MS

    // ---- usage/rate limits (codex /api/codex/usage) ----
    const usageEndpoint =
      o.usageEndpoint === null
        ? undefined
        : o.usageEndpoint ?? `${baseURL.replace(/\/+$/, "")}/api/codex/usage`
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
     * the endpoint is switched off, or there is no token to ask with.
     * Undefined when nothing went wrong and the quota simply was not asked
     * for yet.
     */
    const usageMissing = (): string | undefined =>
      usage.error ?? (usageEndpoint === undefined ? "the usage endpoint is switched off" : manager.held() ? undefined : NO_TOKEN_TO_ASK_WITH)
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
          const snapshot = await fetchCodexUsage(usageEndpoint, token, { folderId, log })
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
    const adoptFolder = (next: string | undefined, source: "yc" | "subscriptions" = "yc", keepList = false) => {
      if (folderId === next) return
      // The sessions go after the folder when the models were of another
      // folder: the working one, or the one of the saved list (a copy that
      // starts after another account signed in).
      const before = folderId ?? inventory.folder
      if (before !== undefined && next !== undefined && before !== next) sessionsFollow = true
      folderId = next
      folderSource = next === undefined ? undefined : source
      listKept = keepList && next === undefined
      if (!listKept && inventory.folder !== undefined && inventory.folder !== next) dropInventory()
    }
    /**
     * The user signed out: what was found for the account of the token is
     * forgotten — the folder of the subscriptions and the quota. The list of
     * the models of that folder stays offered until the next sign-in (see
     * `listKept`): without a token it cannot be used. The folder of an
     * option or of the profile of `yc` stays: that is the choice of the
     * user, not of the account.
     */
    const forgetAccount = () => {
      selectedSubscription = undefined
      if (folderSource === "subscriptions") adoptFolder(undefined, "subscriptions", true)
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
      if (folderId !== account.folderId || folderSource !== "subscriptions") adoptFolder(account.folderId, "subscriptions")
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
            allCodex(await fetchCodexModels(codexModelsEndpoint, currentToken, { folderId: folder, log }))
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
      log.warn("the listing is switched off (codexModelsEndpoint=null) and the models option is empty: the provider has no models")
    }
    const kickRefresh = () =>
      manager
        .ensure()
        .then(async () => {
          // The sign-in is the token and its account: the folder of the
          // subscriptions is part of the record of the token, and the round
          // that has the token has the folder. An option `folderId` or the
          // profile of `yc` names the folder without the account.
          takeTheAccount()
          // The usage is asked for first and is not waited for: the indicator
          // must not depend on how fast the model catalog answers.
          void refreshUsage()
          if (codexModelsEndpoint !== undefined && Date.now() - inventory.checkedAt > modelsCacheMs) {
            await refreshModels()
          }
          await ctx.provider.reload()
          await moveSessions()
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
        })
    /**
     * `/yc-auth` brought a token that may belong to another account: the
     * quota of the previous one is not shown any more, and everything else
     * follows in the round that starts now, which takes the folder from the
     * account of the token. Nothing starts from the event `auth.succeeded`:
     * it is sent while the attempt still holds its lock, and a round started
     * then asks for a new token too early (see `force()` of the manager).
     */
    const followTheAccount = () => {
      forgetUsage()
      void kickRefresh()
    }
    // `yc` gives the folder in the background: the provider is already
    // registered, and a reload adds the folder to its settings as soon as it is
    // known. The first round starts after that: the listing needs the folder.
    /**
     * The first round. The manager knows the saved token from the start
     * (`initial`), so its state is right before the round; a record that
     * turns out incomplete is not worked with (`readStored`): its token is
     * given up first, and the round signs in anew. By now the profile of `yc`
     * has said whether it names a folder.
     */
    const firstRound = () => {
      const state = ofThisWay(stored)
      if (state === undefined || !incomplete(state)) return kickRefresh()
      manager.forget(state.token)
      // The provider is told at once that there is no token to work with; the sign-in that follows brings its own.
      return ctx.provider.reload().then(kickRefresh)
    }
    const firstRefresh = folderFromYc
      ? folderFromYc
          .then((fromYc) => {
            const wasKnown = folderId !== undefined
            adoptFolder(fromYc)
            return wasKnown || fromYc === undefined ? undefined : ctx.provider.reload()
          })
          .then(firstRound)
      : firstRound()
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
        // The token is another one: everything of its account is asked for anew.
        if (elsewhere === "adopted") return followTheAccount()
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

    // The timer is the way that always works, every two minutes:
    const windowTimer = setInterval(() => void checkOtherWindows("timer"), 2 * 60_000)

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

    // ---- 401 rescue + 429 rate-limit backoff ----
    const retryHook = await ctx.session.hook("retry", async (event) => {
      if (event.model.providerID !== providerID) return
      const message = event.error.message ?? ""
      const is401 = event.error.status === 401 || /401|unauthorized/i.test(message)
      const is429 = event.error.status === 429 || /429|rate.?limit/i.test(message)
      if (!is401 && !is429) return
      if (is429) {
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
      if (event.attempt >= 3) {
        log.warn("the request is not repeated: three attempts are over", { attempt: event.attempt })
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
        if (!(err instanceof SignInStoppedError)) log.error("refresh during retry failed", { error: (err as Error).message })
      }
    })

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
        followTheAccount()
        await ctx.provider.reload()
        return {
          text:
            oauth === undefined
              ? `IAM token refreshed, valid until ${new Date(state.expiresAt).toLocaleString()}`
              : `Signed in to Yandex AI Studio: the token is valid until ${new Date(state.expiresAt).toLocaleString()}`,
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
        return {
          text:
            oauth === undefined
              ? `Could not refresh the IAM token: ${(err as Error).message}`
              : `Could not sign in to Yandex AI Studio: ${reason}`,
          variant: "error",
        }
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

    // ---- the commands of the server ----
    // They are the actions of the table (`src/commands.ts`). The windows of
    // the plugin (`/yc-debug`, `/yc-usage`) are commands of the interface part
    // alone: a name belongs to one part, or OpenCode lists it twice.
    await ctx.command.transform((editor) => {
      for (const command of pluginCommands(effectiveAuthMethod)) {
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

    return () => {
      clearInterval(timer)
      if (usageTimer !== undefined) clearInterval(usageTimer)
      clearInterval(windowTimer)
      subscription.abort()
      void retryHook.dispose()
      log.info("plugin unloaded")
      // The lines that wait are written before the log is closed.
      void log.dispose()
    }
  },
})
