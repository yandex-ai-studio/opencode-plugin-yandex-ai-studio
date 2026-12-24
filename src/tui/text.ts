import { QUOTA_WARN_PERCENT, type DebugReport, type SignInStage, type UsageRefresh } from "../rpc.js"
import type { SignInStageName } from "../signin-stage.js"

/**
 * Texts of the TUI part (toasts and footer), kept apart from the JSX so they
 * can be checked without loading the TUI runtime.
 */

export type ToastVariant = "info" | "success" | "warning" | "error"

export interface UsagePercentages {
  readonly primaryPercent: number
  readonly secondaryPercent: number
}

/**
 * The browser is open for the sign-in and the plugin waits: who is signing
 * in (`yc` with its profile, or the OAuth sign-in) and for how long.
 */
/** The time in minutes, or in seconds when there is less than a minute: for a sign-in that may take 30 seconds. */
function waitingTime(timeoutMs: number): string {
  return timeoutMs < 60_000 ? `${Math.round(timeoutMs / 1_000)} s` : `${Math.round(timeoutMs / 60_000)} min`
}

export function authWaitingMessage(profile: string | undefined, timeoutMs: number, method: "yc" | "oauth" = "yc"): string {
  const minutes = Math.round(timeoutMs / 60_000)
  if (method === "oauth") return `Sign in to Yandex AI Studio: a browser is open for you to log in. Waiting up to ${minutes} min.`
  const whom = profile ? `profile "${profile}"` : "the default profile"
  return `Sign in to Yandex Cloud (${whom}): a browser is open for you to log in. Waiting up to ${minutes} min.`
}

/**
 * The sign-in succeeded; valid until the given time of day. The OAuth
 * sign-in is a sign-in to Yandex AI Studio, not a token of the CLI of Yandex Cloud.
 */
export function authSucceededMessage(
  expiresAt: number,
  method: "yc" | "oauth" = "yc",
  timeOfDay = new Date(expiresAt).toLocaleTimeString(),
): string {
  return method === "oauth"
    ? `Signed in to Yandex AI Studio (the token is valid until ${timeOfDay})`
    : `IAM token refreshed (valid until ${timeOfDay})`
}

export function limitReachedMessage(usage: UsagePercentages): string {
  return `Subscription limit reached (${usage.primaryPercent}% of the 5h window / ${usage.secondaryPercent}% of the week)`
}

/** A line of the window of the sign-in: the text and the colour of the theme it has. */
export interface SignInWindowLine {
  readonly text: string
  readonly tone: "base" | "muted" | "error"
}

/**
 * The window of the sign-in, line by line, for the stage it is in (see
 * `src/signin-stage.ts`). While the browser is open for the sign-in the
 * window says what is waited for and what closing it does; when the attempt
 * failed, the window stays with the reason until the user closes it.
 */
export function signInWindowLines(stage: SignInStage | undefined): readonly SignInWindowLine[] {
  if (stage === undefined) return []
  switch (stage.stage) {
    case "closed":
      return []
    case "browser":
      return [
        { text: stage.method === "oauth" ? SIGN_IN_WINDOW.leadOauth : SIGN_IN_WINDOW.lead, tone: "base" },
        { text: SIGN_IN_WINDOW.waiting(stage.timeoutMs), tone: "muted" },
        ...(stage.profile !== undefined ? [{ text: SIGN_IN_WINDOW.profile(stage.profile), tone: "muted" as const }] : []),
      ]
    case "retry":
      return [
        { text: stage.reason, tone: "base" },
        { text: SIGN_IN_WINDOW.retry, tone: "muted" },
      ]
    case "error":
      return [
        { text: SIGN_IN_WINDOW.failed, tone: "base" },
        { text: stage.reason, tone: "error" },
        { text: SIGN_IN_WINDOW.close, tone: "muted" },
      ]
  }
}

/**
 * The texts of the window of the sign-in.
 */
export const SIGN_IN_WINDOW = {
  title: "Yandex AI Studio: sign-in",
  lead: "yc opened a browser for you to sign in to Yandex Cloud.",
  /** The same for the OAuth sign-in: the plugin opened the browser itself. */
  leadOauth: "A browser is open for you to sign in to Yandex AI Studio.",
  /** How long OpenCode waits, and what closing the window does. */
  waiting: (timeoutMs: number) =>
    `Finish the sign-in in the browser. OpenCode waits up to ${waitingTime(timeoutMs)}; closing this window cancels the sign-in.`,
  profile: (profile: string) => `Profile: ${profile}`,
  /** The attempt failed while the window was open: the reason follows, and the window stays until the user closes it. */
  failed: "The sign-in did not happen.",
  /** How to go on from the window with the reason of a failure. */
  close: "Close this window to go on. To sign in, run /yc-auth.",
  /** A request that is asked again (the stage `retry` is reserved): the window stays open, and closing it cancels the wait. */
  retry: "The request is asked again. Closing this window cancels the wait.",
} as const

/**
 * The column where the text of the messages starts inside a session: the
 * messages of OpenCode stand in a box with this left padding. The line of the
 * plugin above the prompt input is indented the same way, so it belongs to the
 * text of the session and not to the frame around it. OpenCode 2.5.1 has this
 * number as a literal in `packages/tui/src/routes/session/index.tsx` and
 * exports no constant for it; the test in the real interface compares the
 * columns of a message and of this line, so a change in OpenCode shows here.
 */
export const MESSAGE_INDENT = 3

/**
 * How many empty rows the line above the prompt input inside a session keeps
 * from the input. OpenCode keeps its own "N queued" — the element it draws
 * in the same place, right above the input — one row apart from it
 * (`marginBottom={1}` in `QueuedPromptDock` of
 * `packages/tui/src/routes/session/index.tsx` of OpenCode 2.5.1); the line
 * of the plugin follows. The test in the real interface checks that the
 * frame of the input starts one row below the line.
 */
export const ADVICE_MARGIN_BOTTOM = 1

/** The line above the prompt input inside a session: indented like the messages of the session. */
export function adviceLine(indicator: string, sentence: string): string {
  return `${" ".repeat(MESSAGE_INDENT)}${indicator} ${sentence}`
}

/** Footer text: the usage of the short and of the weekly window. */
export function footerText(usage: UsagePercentages): string {
  return `YC[${usage.primaryPercent}%/${usage.secondaryPercent}%]`
}

/** The two states without a sign-in: the browser sign-in was not completed, or the attempt broke before the browser. */
export type NoSignIn = "signed-out" | "failed"

/**
 * The plugin without a sign-in: the browser sign-in was not completed, or the
 * attempt broke before the browser.
 *
 * - `indicator`: what the row under the prompt input shows, in red. The row
 *   is shared with other things, so there is room for the indicator alone.
 * - `toast`: the whole sentence, as a toast once when the state begins, and as
 *   a line of its own above the prompt input inside a session.
 */
export const NO_SIGN_IN: Record<NoSignIn, { readonly indicator: string; readonly toast: string }> = {
  "signed-out": {
    indicator: "YC[SIGN IN]",
    toast: "Yandex AI Studio is not signed in. Run /yc-auth to sign in.",
  },
  failed: {
    indicator: "YC[ERROR]",
    toast: "Yandex AI Studio could not get a token. Run /yc-auth to try again.",
  },
}

/** The kinds of feedback the theme of OpenCode has colours for (the kinds of the toasts). */
export type Feedback = "success" | "warning" | "error"

/**
 * Feedback of the footer: error from the warning threshold in either window,
 * success otherwise. The colour is the theme's own (see `renderStatus` in
 * `index.tsx`), so the indicator follows the theme the user has chosen.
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
export interface WindowLine {
  readonly kind: "heading" | "row"
  /** The name of the value; empty for a heading or a line without a name. */
  readonly label: string
  readonly text: string
  /** The colour of the value; undefined is the plain text colour. */
  readonly feedback?: Feedback
}

const heading = (text: string): WindowLine => ({ kind: "heading", label: "", text })
const row = (label: string, text: string, feedback?: Feedback): WindowLine => ({ kind: "row", label, text, feedback })

/**
 * The hint in the footer of a window whose body scrolls: the rows of the body
 * that are on view, and the keys that scroll it. Nothing when the whole body
 * is on view: then there is nothing to scroll.
 *
 * `top` is the first row on view, counted from 0; `shown` is how many rows
 * the body shows; `total` is how many rows the lines of the body take.
 */
export function scrollHint(top: number, shown: number, total: number): string {
  if (shown >= total) return ""
  // The first row on view is never before the start of the body, nor past its last screenful.
  const first = Math.max(1, Math.min(top + 1, total - shown + 1))
  return `rows ${first}–${first + shown - 1} of ${total} · scroll ↑/↓ · pgup/pgdn page · home/end`
}

const TOKEN_STATE: Record<string, { text: string; feedback: Feedback }> = {
  valid: { text: "valid", feedback: "success" },
  refreshing: { text: "refreshing", feedback: "warning" },
  interactive: { text: "waiting for the sign-in in the browser", feedback: "warning" },
  expired: { text: "expired", feedback: "error" },
  missing: { text: "missing", feedback: "error" },
  // The plugin makes no attempt of its own from these two: `/yc-auth` or a new start of OpenCode.
  "signed-out": { text: "signed out", feedback: "error" },
  failed: { text: "failed", feedback: "error" },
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
const REFRESH_TOKEN: Record<string, { text: string; feedback?: Feedback }> = {
  present: { text: "present" },
  // Two cases when the sign-in in the browser is needed again every time the token ends.
  none: { text: "none: sign in again every 12 h", feedback: "warning" },
  rejected: { text: "rejected by the server: sign in again every 12 h", feedback: "warning" },
}
const SIGN_IN_KEY: Record<string, { text: string; feedback?: Feedback }> = {
  present: { text: "present" },
  "not created yet": { text: "not created yet" },
  // The file of the key is damaged: the plugin does not replace it, the user decides.
  unreadable: { text: "unreadable", feedback: "error" },
}
/** The stage of the window of the sign-in (`token.window` of the report): open in every stage but `closed`. */
const SIGN_IN_WINDOW_STAGE: Record<SignInStageName, { text: string; feedback?: Feedback }> = {
  closed: { text: "closed" },
  browser: { text: "open: waiting for the sign-in in the browser" },
  retry: { text: "open: waiting before a request is asked again", feedback: "warning" },
  error: { text: "open: the reason of a failure is shown", feedback: "error" },
}
/** What the OAuth sign-in keeps between its attempts; `yc` has nothing of the kind. */
const oauthLines = (token: DebugReport["token"], now: number): WindowLine[] => [
  ...(token.refresh !== undefined ? [row("Refresh token", REFRESH_TOKEN[token.refresh]?.text ?? "unknown", REFRESH_TOKEN[token.refresh]?.feedback)] : []),
  ...(token.refreshedAt !== undefined ? [row("Last refresh", agoText(token.refreshedAt, now))] : []),
  ...(token.key !== undefined ? [row("Sign-in key", SIGN_IN_KEY[token.key]?.text ?? "unknown", SIGN_IN_KEY[token.key]?.feedback)] : []),
]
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
 * other sections hold what the plugin found out while running: the folder
 * and its cloud, the token, the models and the quota.
 */
export function debugLines(report: DebugReport, now = Date.now()): WindowLine[] {
  const { folder, cloudId } = report.subscription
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
    // A key of the config that is not an option of this version does nothing:
    // it may be a misspelt name or an option that was removed.
    ...(report.unknownOptions !== undefined && report.unknownOptions.length > 0
      ? [row("Ignored", `options this version does not read: ${report.unknownOptions.join(", ")}`, "warning")]
      : []),
    heading("Subscription Info"),
    // The plugin takes the folder from an option, from the profile of `yc` or from the subscriptions.
    ...(folder !== null
      ? [
          row("Folder", folder.id),
          // The names come from Resource Manager of Yandex Cloud.
          ...(folder.name !== undefined ? [row("Folder name", folder.name)] : []),
          row("Folder source", FOLDER_SOURCE[folder.source] ?? "unknown source"),
          // The cloud is the one the folder is in; its id comes from the answer about the folder or from the subscription.
          ...(cloudId !== undefined ? [row("Cloud", cloudId)] : []),
          ...(report.subscription.cloudName !== undefined ? [row("Cloud name", report.subscription.cloudName)] : []),
        ]
      : report.subscription.folderPending === true
        ? [row("Folder", "still being looked up")]
        : [row("Folder", "not found", "warning")]),
    // The subscription the folder comes from, with every field the API gave that is not on view
    // above: its folder and its cloud are the rows `Folder` and `Cloud`. A subscription that names
    // another folder or cloud than the working one keeps its row: the difference is what matters then.
    ...Object.entries(report.subscription.selected ?? {})
      .filter(([field, value]) => !((field === "folder_id" && value === folder?.id) || (field === "cloud_id" && value === cloudId)))
      .map(([field, value]) => row(SUBSCRIPTION_FIELD[field] ?? field, value)),
    // The plan and the windows are the quota of this subscription.
    ...(usage === null
      ? [row("Quota", "not fetched yet")]
      : [
          row("Plan", usage.planType),
          row("Windows", `5h ${usage.primaryPercent}% · 7d ${usage.secondaryPercent}%`, usageFeedback),
        ]),
    heading("Token"),
    row("State", state.text, state.feedback),
    // Why there is no sign-in, whole: the output of `yc` may be several lines, kept here as one.
    ...(token.error !== undefined ? [row("Error", token.error.replace(/\s+/g, " ").trim(), "error")] : []),
    // The stage of the window of the sign-in, as the storage of the plugin holds it: the same in every window of OpenCode.
    ...(token.window !== undefined ? [row("Sign-in window", SIGN_IN_WINDOW_STAGE[token.window]?.text ?? "unknown", SIGN_IN_WINDOW_STAGE[token.window]?.feedback)] : []),
    ...(token.expiresAt !== undefined ? [row("Valid until", timeText(token.expiresAt))] : []),
    ...(token.preview !== undefined ? [row("Token", token.preview)] : []),
    ...(token.method === "oauth" ? oauthLines(token, now) : []),
    heading("Models"),
    row("Total", `${models.total}: ${models.configured} from the options, ${models.remote} from the API`),
    row("List", listText(models, now), models.remote === 0 ? "warning" : undefined),
    // The messages of the plugin are in this file: it is the first place to look when something is off.
    heading("Log"),
    row("File", report.log.file),
    row("Level", report.log.level),
    ...(report.log.failures !== undefined ? [row("Lost", `${report.log.failures} lines could not be written`, "error")] : []),
  ]
}

/** Lines as plain text: a heading on its own line, a row as "name: value". */
const linesText = (lines: readonly WindowLine[]) =>
  lines
    .map((line) => (line.kind === "heading" ? `\n${line.text}` : `  ${line.label === "" ? "" : `${line.label}: `}${line.text}`))
    .join("\n")
    .trim()

/** The window of `/yc-debug` as plain text, for `copy c`. */
export function debugText(report: DebugReport, now = Date.now()): string {
  return linesText(debugLines(report, now))
}

// ---- the `/yc-usage` window ----

/** When a quota window resets: "resets in 1 h 5 min"; empty when the time is not known. */
export function resetText(resetAt: number | undefined, now = Date.now()): string {
  if (resetAt === undefined) return ""
  const seconds = Math.max(0, Math.round((resetAt - now) / 1000))
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const left = d > 0 ? `${d} d ${h} h` : h > 0 ? `${h} h ${m} min` : `${m} min`
  return `resets in ${left}`
}

/**
 * The lines of the window of `/yc-usage`: the plan, both quota windows with
 * the time left before each one resets, and when the numbers were taken.
 * A window from the warning threshold on is a warning, an exhausted limit an
 * error: the meanings the toasts of the plugin have.
 */
export function usageLines(result: UsageRefresh | undefined, now = Date.now()): WindowLine[] {
  if (result === undefined) return []
  if (result.usage === null) return [row("", result.error, "error")]
  const usage = result.usage
  const feedback = (percent: number): Feedback | undefined =>
    usage.limitReached ? "error" : percent >= QUOTA_WARN_PERCENT ? "warning" : undefined
  const window = (label: string, percent: number, resetAt: number | undefined): WindowLine => {
    const reset = resetText(resetAt, now)
    return row(label, reset === "" ? `${percent}%` : `${percent}%, ${reset}`, feedback(percent))
  }
  return [
    row("Plan", usage.planType),
    window("5h window", usage.primaryPercent, usage.primaryResetAt),
    window("7d window", usage.secondaryPercent, usage.secondaryResetAt),
    // No icon before the words: the renderer of OpenCode leaves an empty column after one.
    ...(usage.limitReached ? [row("", "Limit reached!", "error")] : []),
    // The numbers can be old when the API did not answer just now.
    row("Updated", agoText(usage.checkedAt, now)),
  ]
}

/** The window of `/yc-usage` as plain text, for `copy c`. */
export function usageText(result: UsageRefresh, now = Date.now()): string {
  return linesText(usageLines(result, now))
}
