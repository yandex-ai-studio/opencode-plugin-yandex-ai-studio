import { Rpc } from "@opencode/plugin/rpc"
import type { SignInState } from "./token.js"

/**
 * Single source of truth for the "quota almost exhausted" threshold, shared
 * by the server (toasts logic in the usage command text) and the TUI part
 * (toast + footer color). Must stay in sync with nothing else.
 */
export const QUOTA_WARN_PERCENT = 80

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
      readonly source: "option" | "yc" | "subscriptions"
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
    /** How the plugin gets its token. */
    readonly method?: "yc" | "oauth"
    /** Only for `oauth`: the state of the saved refresh token. */
    readonly refresh?: "present" | "none" | "rejected"
    /** Only for `oauth`: when the token last came from the server; absent before the first time. */
    readonly refreshedAt?: number
    /** Only for `oauth`: the key the requests of the sign-in are signed with. */
    readonly key?: "present" | "not created yet" | "unreadable"
  }
  readonly models: {
    readonly total: number
    readonly configured: number
    readonly remote: number
    /** True while the list is the one saved by the previous run. */
    readonly fromSavedList: boolean
    readonly remoteCheckedAt?: number
  }
  readonly usage: {
    readonly planType: string
    readonly primaryPercent: number
    readonly secondaryPercent: number
    readonly limitReached: boolean
  } | null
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

export const YandexAuth = Rpc.define({
  id: "yandex-ai-studio",
  methods: {
    status: {
      // No input, output is the current token state (never the token itself).
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["valid", "refreshing", "interactive", "signed-out", "expired", "missing", "failed"] },
          expiresAt: { type: "number" },
          /** How long the browser sign-in may take; only while the state is `interactive`. */
          timeoutMs: { type: "number" },
          /** Undefined when the plugin runs without the `profile` option. */
          profile: { type: "string" },
          method: { type: "string", enum: ["yc", "oauth"] },
        },
        required: ["state", "method"],
        additionalProperties: false,
      },
    },
    /**
     * Cancels the sign-in whose browser is open: `yc` is stopped, or the
     * listener of the OAuth sign-in is closed, and the state becomes
     * `signed-out`. `cancelled` is false when there was no
     * such sign-in to cancel; then nothing happened.
     */
    cancel: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: { cancelled: { type: "boolean" } },
        required: ["cancelled"],
        additionalProperties: false,
      },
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
                  source: { type: "string", enum: ["option", "yc", "subscriptions"] },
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
              /** How the plugin gets its token. */
              method: { type: "string", enum: ["yc", "oauth"] },
              refresh: { type: "string", enum: ["present", "none", "rejected"] },
              refreshedAt: { type: "number" },
              key: { type: "string", enum: ["present", "not created yet", "unreadable"] },
            },
            required: ["state", "refreshing", "method"],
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
        required: ["options", "subscription", "token", "models", "usage", "log"],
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
     * Human-readable report requested via /yc-auth: shown by the TUI part
     * as a toast. Unlike a synthetic session message, this never
     * reaches the model — the agent is not asked to respond to it.
     */
    "usage.report": {
      schema: {
        type: "object",
        properties: {
          text: { type: "string" },
          variant: { type: "string", enum: ["info", "success", "warning", "error"] },
        },
        required: ["text", "variant"],
        additionalProperties: false,
      },
    },
    /**
     * A browser is open for the sign-in (`yc` opened it, or it is the OAuth
     * sign-in) and the plugin waits until the user completes it (up to
     * `timeoutMs`).
     */
    "auth.waiting": {
      schema: {
        type: "object",
        properties: {
          /** Undefined when the plugin runs without the `profile` option. */
          profile: { type: "string" },
          method: { type: "string", enum: ["yc", "oauth"] },
          timeoutMs: { type: "number" },
        },
        required: ["timeoutMs"],
        additionalProperties: false,
      },
    },
    "auth.succeeded": {
      schema: {
        type: "object",
        properties: {
          /** Undefined when the plugin runs without the `profile` option. */
          profile: { type: "string" },
          method: { type: "string", enum: ["yc", "oauth"] },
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
          /** Undefined when the plugin runs without the `profile` option. */
          profile: { type: "string" },
          method: { type: "string", enum: ["yc", "oauth"] },
          reason: { type: "string" },
          timedOut: { type: "boolean" },
        },
        required: ["reason", "timedOut"],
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
  },
})
