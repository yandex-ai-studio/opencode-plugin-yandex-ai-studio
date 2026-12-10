import { QUOTA_WARN_PERCENT, type DebugReport } from "./rpc.js"

/**
 * Texts of the TUI part (toasts and footer), kept apart from the JSX so they
 * can be checked without loading the TUI runtime.
 */

export type ToastVariant = "info" | "success" | "warning" | "error"

export interface UsagePercentages {
  readonly primaryPercent: number
  readonly secondaryPercent: number
}

/** The browser login is open: which profile is logging in and how long it may take. */
export function authWaitingMessage(profile: string | undefined, timeoutMs: number): string {
  const minutes = Math.round(timeoutMs / 60_000)
  const whom = profile ? `profile "${profile}"` : "the default profile"
  return `Sign in to Yandex Cloud (${whom}): a browser is open for you to log in. Waiting up to ${minutes} min.`
}

/** The token was refreshed; valid until the given time of day. */
export function authSucceededMessage(expiresAt: number, timeOfDay = new Date(expiresAt).toLocaleTimeString()): string {
  return `IAM token refreshed (valid until ${timeOfDay})`
}

export function limitReachedMessage(usage: UsagePercentages): string {
  return `Subscription limit reached (${usage.primaryPercent}% of the 5h window / ${usage.secondaryPercent}% of the week)`
}

export function quotaWarningMessage(usage: UsagePercentages): string {
  return `Quota almost exhausted: ${usage.primaryPercent}% of the 5h window`
}

/** Footer text: the usage of the short and of the weekly window. */
export function footerText(usage: UsagePercentages): string {
  return `YC[${usage.primaryPercent}%/${usage.secondaryPercent}%]`
}

/** The kinds of feedback the theme of OpenCode has colours for (the kinds of the toasts). */
export type Feedback = "success" | "warning" | "error"

/**
 * Feedback of the footer: error from the warning threshold in either window,
 * success otherwise. The colour is the theme's own (see `renderStatus` in
 * `tui.tsx`), so the indicator follows the theme the user has chosen.
 */
export function footerFeedback(usage: UsagePercentages): Feedback {
  const exhausted = usage.primaryPercent >= QUOTA_WARN_PERCENT || usage.secondaryPercent >= QUOTA_WARN_PERCENT
  return exhausted ? "error" : "success"
}

// ---- the `/yc-debug` window ----

/** The pause before the second attempt, the third one and so on; the last one is repeated. */
export const DEBUG_RETRY_PAUSES_MS: readonly number[] = [250, 500, 1_000, 2_000]
/** How long to keep asking in total before the window reports a failure. */
export const DEBUG_RETRY_LIMIT_MS = 20_000

/** The outcome of `withRetries`: the value, or the text of the last error. */
export type Attempt<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: string }

/** How a wait asks: how long in total, with which pauses, and whether what waits is still there. */
export interface WaitOptions {
  readonly limitMs?: number
  readonly pausesMs?: readonly number[]
  readonly sleep?: (ms: number) => Promise<void>
  readonly now?: () => number
  readonly alive?: () => boolean
}

/**
 * Runs `load` and, when it fails, runs it again after a growing pause.
 *
 * The server part of the plugin may still be loading when the window is
 * first opened: its first request gets no answer, and the next one does. So
 * one failure is not a failure. After `limitMs` in total the last error is
 * returned. Nothing more is run once `alive` says the window is gone.
 */
export async function withRetries<T>(
  load: () => Promise<T>,
  options: WaitOptions = {},
): Promise<Attempt<T>> {
  const limitMs = options.limitMs ?? DEBUG_RETRY_LIMIT_MS
  const pausesMs = options.pausesMs ?? DEBUG_RETRY_PAUSES_MS
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const alive = options.alive ?? (() => true)
  const startedAt = now()
  for (let attempt = 0; ; attempt++) {
    let error: unknown
    try {
      return { ok: true, value: await load() }
    } catch (caught) {
      error = caught
    }
    const pauseMs = pausesMs[Math.min(attempt, pausesMs.length - 1)]
    if (!alive() || now() + pauseMs - startedAt > limitMs) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
    await sleep(pauseMs)
  }
}

// ---- the footer indicator when the interface part starts ----

/** The pauses between the asks for the usage; the last one is repeated. */
export const USAGE_POLL_PAUSES_MS: readonly number[] = [500, 1_000, 2_000]
/** How long to keep asking in total; after that the footer waits for the event alone. */
export const USAGE_POLL_LIMIT_MS = 15_000

/**
 * The footer learns the usage from an event, and an event is not repeated:
 * when the interface part starts after the server part has sent it (a new
 * window, a reload of the plugin), the indicator would stay empty until the
 * next fetch. So the current snapshot is asked for until it is there. The
 * server part may still be loading, so an ask that fails counts as "not yet".
 * After `limitMs` in total `undefined` is returned. Nothing more is run once
 * `alive` says the part is gone.
 */
export async function askUntil<T>(ask: () => Promise<T | null | undefined>, options: WaitOptions = {}): Promise<T | undefined> {
  const limitMs = options.limitMs ?? USAGE_POLL_LIMIT_MS
  const pausesMs = options.pausesMs ?? USAGE_POLL_PAUSES_MS
  const sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  const now = options.now ?? Date.now
  const alive = options.alive ?? (() => true)
  const startedAt = now()
  for (let attempt = 0; ; attempt++) {
    let value: T | null | undefined
    try {
      value = await ask()
    } catch {
      // Not yet: the same for the footer as no snapshot.
    }
    if (value !== null && value !== undefined) return value
    const pauseMs = pausesMs[Math.min(attempt, pausesMs.length - 1)]
    if (!alive() || now() + pauseMs - startedAt > limitMs) return undefined
    await sleep(pauseMs)
  }
}

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** When something happened: "just now", "5 min ago", "3 h ago". */
export function agoText(at: number, now = Date.now()): string {
  const age = Math.max(0, now - at)
  if (age < MINUTE_MS) return "just now"
  if (age < HOUR_MS) return `${Math.floor(age / MINUTE_MS)} min ago`
  if (age < DAY_MS) return `${Math.floor(age / HOUR_MS)} h ago`
  return `${Math.floor(age / DAY_MS)} d ago`
}

/** One line of the `/yc-debug` window: a heading, or a named value. */
export interface DebugLine {
  readonly kind: "heading" | "row"
  /** The name of the value; empty for a heading or a line without a name. */
  readonly label: string
  readonly text: string
  /** The colour of the value; undefined is the plain text colour. */
  readonly feedback?: Feedback
}

const heading = (text: string): DebugLine => ({ kind: "heading", label: "", text })
const row = (label: string, text: string, feedback?: Feedback): DebugLine => ({ kind: "row", label, text, feedback })

const TOKEN_STATE: Record<string, { text: string; feedback: Feedback }> = {
  valid: { text: "valid", feedback: "success" },
  refreshing: { text: "refreshing", feedback: "warning" },
  expired: { text: "expired", feedback: "error" },
  missing: { text: "missing", feedback: "error" },
}
const TOKEN_STATE_DEFAULT = { text: "unknown", feedback: "warning" as Feedback }
const FOLDER_SOURCE: Record<string, string> = { option: "from the options", yc: "from the yc profile", subscriptions: "from the subscription" }
/** How the fields of a subscription are named in the window; a field that is not listed keeps the name of the API. */
const SUBSCRIPTION_FIELD: Record<string, string> = {
  id: "Subscription ID",
  cloud_id: "Cloud ID",
  folder_id: "Subscription folder",
  organization_id: "Organization ID",
  created_at: "Created",
  tariff_id: "Tariff ID",
}
const timeText = (at: number) => new Date(at).toLocaleString()
/** An option as the window shows it; an endpoint switched off with `null` is named. */
const optionText = (value: unknown): string =>
  value === null ? "off" : typeof value === "string" ? value : JSON.stringify(value)

const listText = (models: DebugReport["models"], now: number) =>
  models.remote === 0
    ? "empty"
    : `${models.fromSavedList ? "saved from the previous run" : "a fresh API response"}${
        models.remoteCheckedAt === undefined ? "" : `, checked ${agoText(models.remoteCheckedAt, now)}`
      }`

/**
 * The lines of the `/yc-debug` window, in the order they are shown.
 *
 * Everything that comes from the options is in the first section, once. The
 * other sections hold what the plugin found out while running: the folder,
 * the token, the models and the quota.
 */
export function debugLines(report: DebugReport, now = Date.now()): DebugLine[] {
  const { folder } = report.subscription
  const { token, models } = report
  const entries = Object.entries(report.options ?? {})
  const state = TOKEN_STATE[token.state] ?? TOKEN_STATE_DEFAULT
  const usage = report.usage
  const usageFeedback: Feedback | undefined =
    usage === null || (!usage.limitReached && usage.primaryPercent < QUOTA_WARN_PERCENT && usage.secondaryPercent < QUOTA_WARN_PERCENT)
      ? undefined
      : usage.limitReached
        ? "error"
        : "warning"
  return [
    heading("Options"),
    ...(entries.length === 0
      ? [row("", "none: the plugin runs with its default values")]
      : entries.map(([name, value]) => row(name, optionText(value)))),
    heading("Subscription Info"),
    // The plugin takes the folder from an option, from the profile of `yc` or from the subscriptions.
    ...(folder === null
      ? [row("Folder", "not found", "warning")]
      : [row("Folder", folder.id), row("Folder source", FOLDER_SOURCE[folder.source] ?? "unknown source")]),
    // The subscription the folder comes from, with every field the API gave.
    ...Object.entries(report.subscription.selected ?? {}).map(([field, value]) => row(SUBSCRIPTION_FIELD[field] ?? field, value)),
    // The plan and the windows are the quota of this subscription.
    ...(usage === null
      ? [row("Quota", "not fetched yet")]
      : [
          row("Plan", usage.planType),
          row("Windows", `5h ${usage.primaryPercent}% · 7d ${usage.secondaryPercent}%`, usageFeedback),
        ]),
    heading("Token"),
    row("State", state.text, state.feedback),
    ...(token.expiresAt !== undefined ? [row("Valid until", timeText(token.expiresAt))] : []),
    ...(token.preview !== undefined ? [row("Token", token.preview)] : []),
    heading("Models"),
    row("Total", `${models.total}: ${models.configured} from the options, ${models.remote} from the API`),
    row("List", listText(models, now), models.remote === 0 ? "warning" : undefined),
  ]
}

/** The window as plain text, for `copy c`: a heading on its own line, a row as "name: value". */
export function debugText(report: DebugReport, now = Date.now()): string {
  return debugLines(report, now)
    .map((line) => (line.kind === "heading" ? `\n${line.text}` : `  ${line.label === "" ? "" : `${line.label}: `}${line.text}`))
    .join("\n")
    .trim()
}
