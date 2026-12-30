import { Rpc } from "@opencode/plugin/rpc"
import type { AnalyticsType } from "./analytics.js"
import { SIGN_IN_STAGES, type FolderChoice, type SignInStage, type SignInStageName } from "./signin-stage.js"
import type { SignInState } from "./token.js"

export type { FolderChoice, SignInStage } from "./signin-stage.js"


/**
 * Single source of truth for the "quota almost exhausted" threshold, shared
 * by the server (toasts logic in the usage command text) and the TUI part
 * (toast + footer color). Must stay in sync with nothing else.
 */
export const QUOTA_WARN_PERCENT = 80

/** The page with the list of the subscriptions of the account. */
export const SUBSCRIPTIONS_URL = "https://aistudio.yandex.ru/manage/link/subscriptions"

/**
 * The page where the subscriptions are managed: that of the subscription the
 * plugin works with, when the account of the token names one — the folder and
 * the subscription are both in the address, — and otherwise the list of the
 * subscriptions (the folder comes from the option `folderId`, or there is no
 * account yet).
 */
export function subscriptionsUrl(account: { readonly folderId: string; readonly subscription: Readonly<Record<string, string>> } | undefined): string {
  const id = account?.subscription.id
  if (account === undefined || id === undefined || id === "") return SUBSCRIPTIONS_URL
  return `https://aistudio.yandex.ru/manage/folders/${encodeURIComponent(account.folderId)}/subscriptions/${encodeURIComponent(id)}`
}

/**
 * How many browser sign-ins in a row may end without a sign-in before the
 * plugin stops asking by itself, even with `autologin` on (the token
 * manager, `src/token.ts`, counts them in every window of OpenCode alike).
 * The limit lives with the contract because both parts need it: the server
 * part to stop asking, the window of `/yc-debug` to show the count against
 * it.
 */
export const SIGN_IN_ATTEMPTS_LIMIT = 3

/**
 * The id under which the plugin registers its provider when the option
 * `providerID` is not set.
 */
export const DEFAULT_PROVIDER_ID = "yandex-ai-studio"

/**
 * The id of the provider of the plugin: the option `providerID`, or the
 * default. Both parts of the plugin go through here — the server part
 * registers the provider under this id, the interface part tells the models
 * of the plugin by it — so the two never disagree about it.
 */
export function providerIdOf(options: { providerID?: string } | undefined): string {
  return options?.providerID ?? DEFAULT_PROVIDER_ID
}

/**
 * A copy of an object without the fields that have no value. OpenCode rejects
 * an event or an answer of a method whole when a field of the contract is
 * present as `undefined`: the contract wants a value of the named type.
 */
export function withoutEmpty<T extends object>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, field]) => field !== undefined)) as T
}

/**
 * What the `debug` method returns: the data of the `/yc-debug` window.
 *
 * Written by hand next to the schema: the contract is plain JSON Schema,
 * and the type of a result is not derived from it.
 */
export interface DebugReport {
  /** The plugin options that are set, by name. */
  readonly options: Record<string, unknown>
  /**
   * The names of the keys that are set in the config but are not options
   * of this version (a misspelt name, or an option that was removed);
   * absent when there are none.
   */
  readonly unknownOptions?: readonly string[]
  /** The folder the plugin works with, and the subscription it comes from. */
  readonly subscription: {
    /** `null` while the folder is not found. */
    readonly folder: {
      readonly id: string
      readonly source: "option" | "subscriptions"
      /**
       * The name of the folder, as Resource Manager of Yandex Cloud gives it.
       * Absent when the lookups are switched off, when there is no token to
       * ask with, or when Resource Manager gave none (the account has no role
       * on the folder).
       */
      readonly name?: string
    } | null
    /** True while the plugin is still looking for the folder (`folder` is `null` then). */
    readonly folderPending?: boolean
    /**
     * The id of the cloud the folder is in: the answer of Resource Manager
     * about the folder gives it, or the subscription the folder comes from.
     * Absent when neither is known.
     */
    readonly cloudId?: string
    /** The name of the cloud the folder is in, from Resource Manager; absent like the name of the folder. */
    readonly cloudName?: string
    /** The subscription the folder is taken from, with every field the API gave; absent otherwise. */
    readonly selected?: Readonly<Record<string, string>>
  }
  readonly token: {
    /** The state of the sign-in, as the server part names it. */
    readonly state: SignInState
    readonly expiresAt?: number
    readonly refreshing: boolean
    /** The beginning of the token and its length; absent without a token. */
    readonly preview?: string
    /** Why there is no sign-in, in full; only in the states `signed-out` and `failed`. */
    readonly error?: string
    /** The state of the saved refresh token. */
    readonly refresh?: "present" | "none" | "rejected"
    /** When the token last came from the server; absent before the first time. */
    readonly refreshedAt?: number
    /** The key the requests of the sign-in are signed with. */
    readonly key?: "present" | "not created yet" | "unreadable"
    /** The stage of the window of the sign-in (see `SignInStage`): the same in every window of OpenCode. */
    readonly window?: SignInStageName
    /**
     * How many browser sign-ins in a row ended without a sign-in, in every
     * window of OpenCode alike: the plugin stops asking by itself when the
     * count reaches `SIGN_IN_ATTEMPTS_LIMIT`.
     */
    readonly browserSignIns: number
  }
  readonly models: {
    readonly total: number
    readonly configured: number
    readonly remote: number
    /** True while the list is the one saved by the previous run. */
    readonly fromSavedList: boolean
    readonly remoteCheckedAt?: number
    /**
     * The model the plugin gave to the agents without a model of their own —
     * the model new sessions start on; absent while the provider offers none,
     * and with the option `defaultModel` off.
     */
    readonly defaultModel?: string
    /**
     * Why there is no model of new sessions, when the plugin gives none on
     * purpose: `defaultModel` is absent then. Absent when the model is there,
     * and when the provider simply offers none yet.
     */
    readonly defaultModelError?: string
  }
  readonly usage: {
    readonly planType: string
    readonly primaryPercent: number
    readonly secondaryPercent: number
    readonly limitReached: boolean
  } | null
  /**
   * Why there is no quota (`usage` is `null` then), when the plugin knows:
   * the message of the request that failed, `the usage endpoint is switched
   * off`, or `there is no token to ask with; sign in with the /yc-auth
   * command`. Absent when the quota is there, and when nothing went wrong
   * and the quota simply was not asked for yet. The method `refreshUsage`
   * puts the same words after `Could not get the usage data:`.
   */
  readonly usageError?: string
  /** The plugin itself: its version and what OpenCode told about a newer one (see `PluginUpdate`). */
  readonly plugin: {
    /** The version of this copy of the plugin, from its `package.json`. */
    readonly version: string
    /** What OpenCode told about a newer version; the same as in the answer of `status`. */
    readonly update: PluginUpdate
  }
  /** The log of the plugin: where its messages go and from what level. */
  readonly log: {
    /** The file the messages are written to. */
    readonly file: string
    /** The lowest level that is written. */
    readonly level: "DEBUG" | "INFO" | "WARN" | "ERROR"
    /** How many lines could not be written since the start; absent when every line was. */
    readonly failures?: number
  }
}

/**
 * What the plugin tells about a newer version of itself. OpenCode checks
 * the packages of the plugins by itself and marks the plugin in its list
 * of the plugins (see `src/plugin-update.ts`); the plugin reads the mark
 * and names the state here, the same in the answer of `status` (for the
 * hint on the home screen and the command `/yc-update`) and in the report
 * of `debug`.
 *
 * - `available`: the registry has a newer version than the one running;
 *   `/yc-update` installs it;
 * - `updating`: OpenCode is installing a newer version now (asked from its
 *   dialog `/plugins`, or by a package that follows `@latest`);
 * - `current`: the plugin is a package, and OpenCode reports nothing newer
 *   (it may not have asked the registry yet, or could not reach it);
 * - `local`: the plugin runs from a directory, so there is no package to
 *   update;
 * - `disabled`: the option `updateCheck` is off;
 * - `unknown`: OpenCode does not list the plugin at all, or lists it
 *   neither as a package nor as a directory.
 *
 * `version` is the version OpenCode installed, `target` the package it was
 * installed as; both are absent unless the plugin is a package (`path` —
 * the directory, for a local copy).
 */
export type PluginUpdate =
  | { readonly state: "available" | "updating" | "current"; readonly version?: string; readonly target: string }
  | { readonly state: "local"; readonly path: string }
  | { readonly state: "disabled" }
  | { readonly state: "unknown" }

/** What the API says about the quota of the subscription. */
export interface UsageSnapshot {
  readonly planType: string
  readonly primaryPercent: number
  readonly secondaryPercent: number
  readonly primaryResetAt?: number
  readonly secondaryResetAt?: number
  /** True when a quota window is exhausted (requests will get 429). */
  readonly limitReached: boolean
  readonly resetAfterSeconds?: number
}

/** The quota as the API gave it, with the time it was read. */
export interface UsageReading extends UsageSnapshot {
  readonly checkedAt: number
}

/**
 * The answer of the method `refreshUsage`: the quota asked for right now, or
 * the reason there is none. Both fields are always there, so the contract
 * of the plugin can check the whole answer.
 */
export type UsageRefresh =
  | { readonly usage: UsageReading; readonly error: null }
  | { readonly usage: null; readonly error: string }

/** The counters of one type of event, as the method `analytics` tells them. */
export interface AnalyticsTypeCount {
  /** The name of the event: `opencode.<stem>`, one of the table `ANALYTICS_EVENTS`. */
  readonly type: AnalyticsType
  /** Made since the start of the copy (and of the copies of this process and directory it took over). */
  readonly events: number
  /** Taken by the server. */
  readonly sent: number
}

/**
 * What became of the events of one copy of the plugin, as the method
 * `analytics` tells it: the counters of its queue (`QueueStats` of
 * `src/analytics.ts`), the process and the directory of the copy, and when
 * its counters changed last.
 */
export interface AnalyticsRecord {
  /** The process of OpenCode the copy belongs to. */
  readonly pid: number
  /** The directory the copy works in. */
  readonly directory: string
  /** When the counters changed last, in ms. */
  readonly at: number
  /** Made since the start of the copy (and of the copies of this process and directory it took over). */
  readonly events: number
  /** In the queue now: not sent yet. */
  readonly pending: number
  /** Taken by the server. */
  readonly sent: number
  /** Not taken: the server or the network refused the batch twice. */
  readonly failed: number
  /** Taken as a request, but not as events: the server accepted fewer than the batch. */
  readonly rejected: number
  /** Never sent: the queue was full, the event grew too old, or the copy was unloaded before it could be sent. */
  readonly dropped: number
  /** Only the types with at least one event, in the order of the table `ANALYTICS_EVENTS`. */
  readonly byType: readonly AnalyticsTypeCount[]
}

/**
 * The answer of the method `analytics`: what became of the events of the
 * analytics, for the window of `/yc-analytics` in the directory it asked for.
 * OpenCode gives the method to the copy of the directory its server was
 * started in, which may be another directory than the one of the window: the
 * directory asked for is answered from the queue of the copy that answers
 * when it is its own, and from the record of that directory in the storage
 * of the plugin otherwise, where every copy writes its record. The records
 * of the other directories are read from the storage.
 */
export interface AnalyticsReport {
  /** Whether the plugin sends the events now, as the copy that answers is configured. */
  readonly enabled: boolean
  /** The counters of the directory asked for; `null` when the analytics is off and nothing is counted. */
  readonly current: AnalyticsRecord | null
  /** The records of the other directories as the storage holds them, in the order of their directories. */
  readonly others: readonly AnalyticsRecord[]
  /** Why the records of the other copies could not be read; absent when they were. */
  readonly error?: string
}

/**
 * A report to the user: what a command of the plugin came to, in a sentence
 * that the interface part shows as a toast. A report never becomes a prompt
 * the agent answers to.
 */
export interface Report {
  readonly text: string
  readonly variant: "info" | "success" | "warning" | "error"
}

/** A folder of the account as the method `folders` offers it (see `FolderChoice`): with whether it is the one the plugin works with. */
export interface FolderOffer extends FolderChoice {
  /** True for the folder the plugin works with now. */
  readonly current: boolean
  /**
   * The quota of the folder, both windows as the indicator under the prompt
   * shows them. It comes with the names (the answer asked for with `names`);
   * `null` when the quota of this folder did not come, and the window shows
   * nothing for it.
   */
  readonly usage?: UsageSnapshot | null
}

/** The answer of the method `choose`: whether the choice of a folder was taken, and otherwise why. */
export interface ChoiceTaken {
  readonly accepted: boolean
  readonly reason?: string
}

/**
 * The answer of the method `folders`: the folders of the account of the
 * token, or the reason there are none to offer.
 */
export interface FolderList {
  /** Empty when there is a `reason`. */
  readonly folders: readonly FolderOffer[]
  /**
   * Why there are no folders to choose from, when the plugin knows: there
   * is no token, the option `folderId` names the folder, or the
   * subscriptions did not answer.
   */
  readonly reason?: string
}

/**
 * RPC contract of the Yandex AI Studio plugin.
 *
 * The server part emits these events during IAM token lifecycle; the TUI part
 * (and any external client) subscribes to them to surface auth state.
 */
const USAGE_PROPERTIES = {
  planType: { type: "string" },
  primaryPercent: { type: "number" },
  secondaryPercent: { type: "number" },
  primaryResetAt: { type: "number" },
  secondaryResetAt: { type: "number" },
  limitReached: { type: "boolean" },
  resetAfterSeconds: { type: "number" },
} as const
const USAGE_REQUIRED = ["planType", "primaryPercent", "secondaryPercent", "limitReached"]

/** The fields of a report to the user (see `Report`). */
const REPORT_PROPERTIES = {
  text: { type: "string" },
  variant: { type: "string", enum: ["info", "success", "warning", "error"] },
} as const
const REPORT_REQUIRED = ["text", "variant"]
const REPORT_OUTPUT = { type: "object", properties: REPORT_PROPERTIES, required: REPORT_REQUIRED, additionalProperties: false } as const

/** The answer about a newer version of the plugin (see `PluginUpdate`): in the answer of `status` and in the report of `debug`. */
const PLUGIN_UPDATE_PROPERTIES = {
  state: { type: "string", enum: ["available", "updating", "current", "local", "disabled", "unknown"] },
  /** The version OpenCode installed: absent unless the plugin is a package, or when OpenCode did not tell it. */
  version: { type: "string" },
  /** The package OpenCode installed the plugin from: absent unless the plugin is a package. */
  target: { type: "string" },
  /** The directory the plugin runs from: absent unless it is a local copy. */
  path: { type: "string" },
}
const PLUGIN_UPDATE_OUTPUT = { type: "object", properties: PLUGIN_UPDATE_PROPERTIES, required: ["state"], additionalProperties: false } as const

/**
 * The answer of a method that opens a page in the browser: a report when the
 * page could not be opened, and nothing (`null`) when the browser is opening.
 * The browser that opens is the report itself: a toast about it says what the
 * user already sees, and takes the place of a toast that has something to say
 * (there is one toast on the screen, a new one replaces the shown).
 */
const REPORT_OR_NOTHING = { type: ["object", "null"], properties: REPORT_PROPERTIES, required: REPORT_REQUIRED, additionalProperties: false } as const

/**
 * A folder the account has, as the contract carries it (see `FolderChoice`
 * in `src/signin-stage.ts`): its id and its cloud, which the subscription
 * names, and the names Resource Manager of Yandex Cloud gives when it
 * answers in time.
 */
const FOLDER_CHOICE_PROPERTIES = {
  id: { type: "string" },
  cloudId: { type: "string" },
  /** The name of the folder, from Resource Manager; absent when it did not answer in time. */
  name: { type: "string" },
  /** The name of the cloud of the folder, from Resource Manager; absent when it did not answer in time. */
  cloudName: { type: "string" },
} as const
const FOLDER_CHOICE_REQUIRED = ["id", "cloudId"]
const FOLDER_CHOICES = {
  type: "array",
  items: { type: "object", properties: FOLDER_CHOICE_PROPERTIES, required: FOLDER_CHOICE_REQUIRED, additionalProperties: false },
}

/**
 * The stage of the window of the sign-in as the contract carries it (see
 * `src/signin-stage.ts` for the life of the window): every field of every
 * stage, each present only with its own stage.
 */
const STAGE_PROPERTIES = {
  stage: { type: "string", enum: [...SIGN_IN_STAGES] },
  /** Only with `closed`: a sign-in was waited for, and closing the window cancels it. */
  cancelled: { type: "boolean" },
  /** Only with `browser`: how long the browser sign-in may take. */
  timeoutMs: { type: "number" },
  /** Only with `choose`: the folders of the account, among which the user chooses one. */
  folders: FOLDER_CHOICES,
  /** Only with `retry` and `error`: what failed — a request that is asked again, or the sign-in that did not happen. */
  reason: { type: "string" },
  /** Only with `error`: the browser sign-in was not completed in time. */
  timedOut: { type: "boolean" },
} as const
const STAGE_REQUIRED = ["stage"]

/** The fields of the record of one copy in the answer of the method `analytics` (see `AnalyticsRecord`). */
const ANALYTICS_TYPE_COUNT = {
  type: "object",
  properties: { type: { type: "string" }, events: { type: "number" }, sent: { type: "number" } },
  required: ["type", "events", "sent"],
  additionalProperties: false,
}
const ANALYTICS_RECORD = {
  type: "object",
  properties: {
    pid: { type: "number" },
    directory: { type: "string" },
    at: { type: "number" },
    events: { type: "number" },
    pending: { type: "number" },
    sent: { type: "number" },
    failed: { type: "number" },
    rejected: { type: "number" },
    dropped: { type: "number" },
    byType: { type: "array", items: ANALYTICS_TYPE_COUNT },
  },
  required: ["pid", "directory", "at", "events", "pending", "sent", "failed", "rejected", "dropped", "byType"],
  additionalProperties: false,
} as const

export const YandexAuth = Rpc.define({
  id: "yandex-ai-studio",
  methods: {
    /**
     * The state of the sign-in as the copy of the plugin that answers sees
     * it: for the indicator in the status line. The window of the sign-in
     * does not follow it, but the stage (`stage`, the event `auth.stage`),
     * which is the same in every window. The answer also tells what the
     * interface part cannot learn from the options of the plugin, for they
     * do not reach it: the id of the provider (`providerID`).
     */
    status: {
      // No input, output is the current token state (never the token itself).
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["valid", "refreshing", "interactive", "signed-out", "expired", "missing", "failed"] },
          expiresAt: { type: "number" },
          /** The id the plugin registered its provider under (the option `providerID` or its default). */
          providerID: { type: "string" },
          /** What the plugin knows about a newer version of itself (see `PluginUpdate`): for the hint on the home screen and the command `/yc-update`. */
          plugin: PLUGIN_UPDATE_OUTPUT,
        },
        required: ["state", "providerID", "plugin"],
        additionalProperties: false,
      },
    },
    /**
     * The stage of the window of the sign-in as the storage of the plugin
     * holds it (see `SignInStage`). The interface part asks for it when it
     * starts: the event `auth.stage` is not repeated, and any copy of the
     * plugin may answer, for the storage is shared.
     */
    stage: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", properties: STAGE_PROPERTIES, required: STAGE_REQUIRED, additionalProperties: false },
    },
    /**
     * The user closed the window of the sign-in in some window of OpenCode.
     * The window closes in every window, and a sign-in that was waited for
     * is cancelled, in whichever copy of the plugin it goes on. The answer
     * is the stage the storage holds afterwards.
     */
    close: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: "object", properties: STAGE_PROPERTIES, required: STAGE_REQUIRED, additionalProperties: false },
    },
    /**
     * Asks for a sign-in right now, the way `/yc-auth` does in the terminal.
     * The sign-in may be waited for in another window of OpenCode: then the
     * call waits for the end of that sign-in. The answer is the report of
     * the command, for the window that asked; every window learns the
     * outcome of the attempt itself, from the events `auth.succeeded` and
     * `auth.failed`.
     */
    signIn: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: REPORT_OUTPUT,
    },
    /**
     * Signs out, the way `/yc-signout` does in the terminal: the tokens of
     * the sign-in are revoked and forgotten.
     */
    signOut: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: REPORT_OUTPUT,
    },
    /**
     * Opens the page where the subscriptions of the account are managed, in
     * the browser — the way the sign-in opens its page. The window of
     * `/yc-usage` asks for it by the key `m` or by a click on its row about
     * the subscriptions. The answer is a report when the page could not be
     * opened, and nothing when the browser is opening (see
     * `REPORT_OR_NOTHING`): the window shows no toast then.
     */
    openSubscriptions: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: REPORT_OR_NOTHING,
    },
    /**
     * The user chose a folder in the window of the sign-in (the stage
     * `choose`), in whatever window of OpenCode. The choice goes to the
     * storage of the plugin, where the copy whose sign-in waits for it
     * reads it; the answer says whether the folder is one of those the
     * window offers, and why it is not.
     */
    choose: {
      input: { type: "object", properties: { folderId: { type: "string" } }, required: ["folderId"], additionalProperties: false },
      output: {
        type: "object",
        properties: {
          /** The choice was taken: the sign-in goes on with the folder. */
          accepted: { type: "boolean" },
          /** Why the choice was not taken; absent when it was. */
          reason: { type: "string" },
        },
        required: ["accepted"],
        additionalProperties: false,
      },
    },
    /**
     * The folders of the account of the token, for the window of
     * `/yc-switch-folder` (see `FolderList`). Without `names` the answer
     * comes at once, with the ids alone; with `names` it waits for the
     * names from Yandex Cloud and for the quota of every folder, never
     * longer than a few seconds. The quota that did not come is `null`.
     */
    folders: {
      input: { type: "object", properties: { names: { type: "boolean" } }, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          folders: {
            type: "array",
            items: {
              type: "object",
              properties: {
                ...FOLDER_CHOICE_PROPERTIES,
                /** True for the folder the plugin works with now. */
                current: { type: "boolean" },
                /** The quota of the folder (the shape of the event `usage.updated`); absent without `names`, `null` when it did not come. */
                usage: { type: ["object", "null"], properties: USAGE_PROPERTIES, required: USAGE_REQUIRED, additionalProperties: false },
              },
              required: [...FOLDER_CHOICE_REQUIRED, "current"],
              additionalProperties: false,
            },
          },
          /** Why there are no folders to choose from; absent when there are. */
          reason: { type: "string" },
        },
        required: ["folders"],
        additionalProperties: false,
      },
    },
    /**
     * Switches the folder of the account to the chosen one, the way
     * `/yc-switch-folder` does in the terminal: the record of the token
     * gets the new account, and every window of OpenCode follows. The
     * answer is the report of the command, for the window that asked.
     */
    chooseFolder: {
      input: { type: "object", properties: { folderId: { type: "string" } }, required: ["folderId"], additionalProperties: false },
      output: REPORT_OUTPUT,
    },
    usage: {
      // Current subscription usage snapshot (or null before the first fetch).
      input: { type: "object", properties: {}, additionalProperties: false },
      output: { type: ["object", "null"], properties: USAGE_PROPERTIES, required: USAGE_REQUIRED, additionalProperties: false },
    },
    /**
     * Asks the API for the usage right now, for the window of `/yc-usage`.
     * The answer is the quota with the time it was read, or the reason there
     * is no quota; the other field is `null`.
     */
    refreshUsage: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          usage: {
            type: ["object", "null"],
            properties: { ...USAGE_PROPERTIES, checkedAt: { type: "number" } },
            required: [...USAGE_REQUIRED, "checkedAt"],
            additionalProperties: false,
          },
          error: { type: ["string", "null"] },
        },
        required: ["usage", "error"],
        additionalProperties: false,
      },
    },
    /**
     * Everything the `/yc-debug` window shows: the options as the plugin
     * received them, what it made of them, the token state, the model list,
     * the usage and the log of the plugin. Never the token itself, only its
     * beginning.
     */
    debug: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          /** The plugin options that are set, by name. */
          options: { type: "object", additionalProperties: true },
          /**
           * The names of the keys that are set in the config but are not
           * options of this version; absent when there are none.
           */
          unknownOptions: { type: "array", items: { type: "string" } },
          /** The folder the plugin works with, and the subscription it comes from. */
          subscription: {
            type: "object",
            properties: {
              /** `null` while the folder is not found. */
              folder: {
                type: ["object", "null"],
                properties: {
                  id: { type: "string" },
                  source: { type: "string", enum: ["option", "subscriptions"] },
                  /** The name of the folder from Resource Manager; absent when there is none. */
                  name: { type: "string" },
                },
                required: ["id", "source"],
                additionalProperties: false,
              },
              /** True while the plugin is still looking for the folder (`folder` is `null` then). */
              folderPending: { type: "boolean" },
              /** The id of the cloud the folder is in; absent when it is not known. */
              cloudId: { type: "string" },
              /** The name of the cloud the folder is in, from Resource Manager; absent when there is none. */
              cloudName: { type: "string" },
              /** The subscription the folder is taken from, with every field the API gave. */
              selected: { type: "object", additionalProperties: { type: "string" } },
            },
            required: ["folder"],
            additionalProperties: false,
          },
          token: {
            type: "object",
            properties: {
              state: {
                type: "string",
                enum: ["valid", "refreshing", "interactive", "signed-out", "failed", "expired", "missing"],
              },
              expiresAt: { type: "number" },
              refreshing: { type: "boolean" },
              /** The beginning of the token and its length; absent without a token. */
              preview: { type: "string" },
              /** Why there is no sign-in, in full; only in the states `signed-out` and `failed`. */
              error: { type: "string" },
              refresh: { type: "string", enum: ["present", "none", "rejected"] },
              refreshedAt: { type: "number" },
              key: { type: "string", enum: ["present", "not created yet", "unreadable"] },
              /** The stage of the window of the sign-in: the same in every window of OpenCode. */
              window: { type: "string", enum: [...SIGN_IN_STAGES] },
              /** How many browser sign-ins in a row ended without a sign-in, in every window of OpenCode alike. */
              browserSignIns: { type: "number" },
            },
            required: ["state", "refreshing", "browserSignIns"],
            additionalProperties: false,
          },
          models: {
            type: "object",
            properties: {
              total: { type: "number" },
              configured: { type: "number" },
              remote: { type: "number" },
              /** True while the list is the one saved by the previous run, not a fresh answer of the API. */
              fromSavedList: { type: "boolean" },
              /** When the API answered with the current list; absent while it has not. */
              remoteCheckedAt: { type: "number" },
              /** The model the plugin gave to the agents without a model of their own; absent while the provider offers none and with the option `defaultModel` off. */
              defaultModel: { type: "string" },
              /** Why the plugin gives no model to new sessions on purpose: the option `defaultModel` is off. */
              defaultModelError: { type: "string" },
            },
            required: ["total", "configured", "remote", "fromSavedList"],
            additionalProperties: false,
          },
          usage: {
            type: ["object", "null"],
            properties: {
              planType: { type: "string" },
              primaryPercent: { type: "number" },
              secondaryPercent: { type: "number" },
              limitReached: { type: "boolean" },
            },
            required: ["planType", "primaryPercent", "secondaryPercent", "limitReached"],
            additionalProperties: false,
          },
          /** Why there is no quota, when the plugin knows; absent otherwise. */
          usageError: { type: "string" },
          /** The plugin itself: its version and what OpenCode told about a newer one. */
          plugin: {
            type: "object",
            properties: {
              /** The version of this copy of the plugin, from its `package.json`. */
              version: { type: "string" },
              /** What OpenCode told about a newer version; the same as in the answer of `status`. */
              update: PLUGIN_UPDATE_OUTPUT,
            },
            required: ["version", "update"],
            additionalProperties: false,
          },
          /** The log of the plugin: the file its messages go to and the lowest level that is written. */
          log: {
            type: "object",
            properties: {
              file: { type: "string" },
              level: { type: "string", enum: ["DEBUG", "INFO", "WARN", "ERROR"] },
              /** How many lines could not be written since the start; absent when every line was. */
              failures: { type: "number" },
            },
            required: ["file", "level"],
            additionalProperties: false,
          },
        },
        required: ["options", "subscription", "token", "models", "usage", "plugin", "log"],
        additionalProperties: false,
      },
    },
    /**
     * What became of the events of the analytics, for the window of
     * `/yc-analytics` in the directory it asks for: whether they are sent,
     * the counters of that directory (from the queue of the copy that
     * answers when it is its own directory, else from its record in the
     * storage), and the records of the other directories from the storage
     * of the plugin. Counts only: never an event, and never what an event
     * was made of.
     */
    analytics: {
      input: {
        type: "object",
        /** The directory the window is open in; absent when the window does not know it yet, and the copy that answers tells of its own. */
        properties: { directory: { type: "string" } },
        additionalProperties: false,
      },
      output: {
        type: "object",
        properties: {
          enabled: { type: "boolean" },
          /** The counters of the directory asked for; `null` when the analytics is off and nothing is counted. */
          current: { ...ANALYTICS_RECORD, type: ["object", "null"] },
          /** The records of the other directories as the storage holds them. */
          others: { type: "array", items: ANALYTICS_RECORD },
          /** Why the records of the other copies could not be read; absent when they were. */
          error: { type: "string" },
        },
        required: ["enabled", "current", "others"],
        additionalProperties: false,
      },
    },
  },
  events: {
    /**
     * Subscription usage/rate limits refreshed (from /v1/api/codex/usage).
     * Percentages are per window: primary = the rolling short window,
     * secondary = the weekly window.
     */
    "usage.updated": {
      schema: {
        type: "object",
        properties: {
          planType: { type: "string" },
          primaryPercent: { type: "number" },
          secondaryPercent: { type: "number" },
          /** Unix ms when the primary window resets (absent = unknown). */
          primaryResetAt: { type: "number" },
          secondaryResetAt: { type: "number" },
          limitReached: { type: "boolean" },
          /** Seconds until the exhausted window resets (absent = unknown). */
          resetAfterSeconds: { type: "number" },
        },
        required: ["planType", "primaryPercent", "secondaryPercent", "limitReached"],
        additionalProperties: false,
      },
    },
    /**
     * A report to every window of OpenCode: shown by the TUI part as a toast.
     * Unlike a synthetic session message, this never reaches the model — the
     * agent is not asked to respond to it. So comes the report of a command
     * of the server (`/yc-auth`, `/yc-signout`) and what one copy of the
     * plugin tells every window (a sign-out in another window, a folder that
     * is not found). The report of an action asked from the command palette
     * does not come this way: it is the answer of `signIn` or `signOut`, to
     * the window that asked.
     */
    "usage.report": {
      schema: { type: "object", properties: REPORT_PROPERTIES, required: REPORT_REQUIRED, additionalProperties: false },
    },
    /**
     * The stage of the window of the sign-in changed (see `SignInStage`):
     * the browser opened for the sign-in, the attempt failed, the sign-in
     * is over, or the user closed the window in some window of OpenCode.
     * Every interface part receives it and shows the same window. The
     * outcome of an attempt that no window waited for is told by
     * `auth.succeeded` and `auth.failed`.
     */
    "auth.stage": {
      schema: { type: "object", properties: STAGE_PROPERTIES, required: STAGE_REQUIRED, additionalProperties: false },
    },
    "auth.succeeded": {
      schema: {
        type: "object",
        properties: {
          expiresAt: { type: "number" },
        },
        required: ["expiresAt"],
        additionalProperties: false,
      },
    },
    "auth.failed": {
      schema: {
        type: "object",
        properties: {
          reason: { type: "string" },
          timedOut: { type: "boolean" },
          /**
           * The user stopped the sign-in: the window was closed in some
           * window of OpenCode, or the user signed out. There is nothing to
           * report then.
           */
          cancelled: { type: "boolean" },
        },
        required: ["reason", "timedOut", "cancelled"],
        additionalProperties: false,
      },
    },
    /**
     * The sign-in shared by the copies of the plugin changed: a copy saved
     * another token, or forgot the token (the sign-out), or its attempt ended
     * without one. Every copy of the plugin in the same server of OpenCode
     * receives the event and reads the storage anew; the interface parts ask
     * for the state anew.
     */
    "yandex-auth.changed": {
      schema: { type: "object", properties: {}, additionalProperties: false },
    },
    /**
     * What the plugin knows about a newer version of itself changed (see
     * `PluginUpdate`): OpenCode finished its check and found a newer version,
     * or began installing one. The event carries nothing: every interface
     * part asks for the state anew (`status`), as after `yandex-auth.changed`.
     * Nothing is told when there is nothing to do — the state itself is what
     * the interface part shows, a toast would only repeat it.
     */
    "update.changed": {
      schema: { type: "object", properties: {}, additionalProperties: false },
    },
  },
})
