import { Rpc } from "@opencode/plugin/rpc"

/**
 * Single source of truth for the "quota almost exhausted" threshold, shared
 * by the server (toasts logic in the usage command text) and the TUI part
 * (toast + footer color). Must stay in sync with nothing else.
 */
export const QUOTA_WARN_PERCENT = 80

/**
 * What the `debug` method returns: the data of the `/yc-debug` window.
 *
 * Written by hand next to the schema: the contract is plain JSON Schema,
 * and the type of a result is not derived from it.
 */
export interface DebugReport {
  /** The plugin options that are set, by name. */
  readonly options: Record<string, unknown>
  /** The options as the plugin understood them. */
  readonly settings: {
    readonly providerID: string
    readonly providerName: string
    readonly baseURL: string
    readonly profile?: string
    readonly ycBin: string
    readonly folderId?: string
    readonly folderSource?: "option" | "yc" | "subscriptions"
    /** `null` when the listing is switched off. */
    readonly modelsCodexEndpoint: string | null
    readonly modelsEndpoint: string | null
    readonly subscriptionsEndpoint: string | null
    readonly usageEndpoint: string | null
    readonly modelsCacheMs: number
    readonly refreshIntervalMs: number
    readonly quietTimeoutMs: number
    readonly interactiveTimeoutMs: number
    readonly tokenTtlMs: number
    readonly safetyMs: number
  }
  readonly token: {
    readonly state: string
    readonly expiresAt?: number
    readonly refreshing: boolean
    /** The beginning of the token and its length; absent without a token. */
    readonly preview?: string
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
}
/**
 * RPC contract of the Yandex AI Studio plugin.
 *
 * The server part emits these events during IAM token lifecycle; the TUI part
 * (and any external client) subscribes to them to surface auth state.
 */
export const YandexAuth = Rpc.define({
  id: "yandex-ai-studio",
  methods: {
    status: {
      // No input, output is the current token state (never the token itself).
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          state: { type: "string", enum: ["valid", "refreshing", "interactive", "expired", "missing", "failed"] },
          expiresAt: { type: "number" },
          /** Undefined when the plugin runs without the `profile` option. */
          profile: { type: "string" },
        },
        required: ["state"],
        additionalProperties: false,
      },
    },
    usage: {
      // Current subscription usage snapshot (or null before the first fetch).
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: ["object", "null"],
        properties: {
          planType: { type: "string" },
          primaryPercent: { type: "number" },
          secondaryPercent: { type: "number" },
          primaryResetAt: { type: "number" },
          secondaryResetAt: { type: "number" },
          limitReached: { type: "boolean" },
          resetAfterSeconds: { type: "number" },
        },
        required: ["planType", "primaryPercent", "secondaryPercent", "limitReached"],
        additionalProperties: false,
      },
    },
    /**
     * Everything the `/yc-debug` window shows: the options as the plugin
     * received them, what it made of them, the token state, the model list
     * and the usage. Never the token itself, only its beginning.
     */
    debug: {
      input: { type: "object", properties: {}, additionalProperties: false },
      output: {
        type: "object",
        properties: {
          /** The plugin options that are set, by name. */
          options: { type: "object", additionalProperties: true },
          settings: {
            type: "object",
            properties: {
              providerID: { type: "string" },
              providerName: { type: "string" },
              baseURL: { type: "string" },
              /** Absent when the plugin runs without the `profile` option. */
              profile: { type: "string" },
              ycBin: { type: "string" },
              /** Absent while the folder is not found yet. */
              folderId: { type: "string" },
              /** Where the folder came from; absent together with `folderId`. */
              folderSource: { type: "string", enum: ["option", "yc", "subscriptions"] },
              /** `null` when the listing is switched off. */
              modelsCodexEndpoint: { type: ["string", "null"] },
              modelsEndpoint: { type: ["string", "null"] },
              subscriptionsEndpoint: { type: ["string", "null"] },
              usageEndpoint: { type: ["string", "null"] },
              modelsCacheMs: { type: "number" },
              refreshIntervalMs: { type: "number" },
              quietTimeoutMs: { type: "number" },
              interactiveTimeoutMs: { type: "number" },
              tokenTtlMs: { type: "number" },
              safetyMs: { type: "number" },
            },
            required: [
              "providerID", "providerName", "baseURL", "ycBin",
              "modelsCodexEndpoint", "modelsEndpoint", "subscriptionsEndpoint", "usageEndpoint",
              "modelsCacheMs", "refreshIntervalMs", "quietTimeoutMs", "interactiveTimeoutMs", "tokenTtlMs", "safetyMs",
            ],
            additionalProperties: false,
          },
          token: {
            type: "object",
            properties: {
              state: { type: "string", enum: ["valid", "refreshing", "interactive", "expired", "missing", "failed"] },
              expiresAt: { type: "number" },
              refreshing: { type: "boolean" },
              /** The beginning of the token and its length; absent without a token. */
              preview: { type: "string" },
            },
            required: ["state", "refreshing"],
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
        },
        required: ["options", "settings", "token", "models", "usage"],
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
     * Human-readable report requested via /yc-usage (or /yc-auth): shown by
     * the TUI part as a toast. Unlike a synthetic session message, this never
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
     * `yc` opened a browser for re-authorization and is blocking until
     * the user completes login (up to `timeoutMs`).
     */
    "auth.waiting": {
      schema: {
        type: "object",
        properties: {
          /** Undefined when the plugin runs without the `profile` option. */
          profile: { type: "string" },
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
          reason: { type: "string" },
          timedOut: { type: "boolean" },
        },
        required: ["reason", "timedOut"],
        additionalProperties: false,
      },
    },
  },
})
