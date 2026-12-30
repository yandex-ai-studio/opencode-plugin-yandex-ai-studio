import {
  QUOTA_WARN_PERCENT,
  SIGN_IN_ATTEMPTS_LIMIT,
  SUBSCRIPTIONS_URL,
  type AnalyticsRecord,
  type AnalyticsReport,
  type DebugReport,
  type FolderChoice,
  type PluginUpdate,
  type SignInStage,
  type UsageRefresh,
  type UsageSnapshot,
} from "../rpc.js"
import type { SignInStageName } from "../signin-stage.js"
import type { HiddenBecause, ShownBecause, Visibility } from "./visibility.js"

/**
 * Texts of the TUI part (toasts and footer), kept apart from the JSX so they
 * can be checked without loading the TUI runtime.
 */

export type ToastVariant = "info" | "success" | "warning" | "error"

export interface UsagePercentages {
  readonly primaryPercent: number
  readonly secondaryPercent: number
}

/** The time in minutes, or in seconds when there is less than a minute: for a sign-in that may take 30 seconds. */
function waitingTime(timeoutMs: number): string {
  return timeoutMs < 60_000 ? `${Math.round(timeoutMs / 1_000)} s` : `${Math.round(timeoutMs / 60_000)} min`
}

/** The browser is open for the sign-in and the plugin waits: for how long. */
export function authWaitingMessage(timeoutMs: number): string {
  const minutes = Math.round(timeoutMs / 60_000)
  return `Sign in to Yandex AI Studio: a browser is open for you to log in. Waiting up to ${minutes} min.`
}

/** The sign-in succeeded; valid until the given time of day. */
export function authSucceededMessage(expiresAt: number, timeOfDay = new Date(expiresAt).toLocaleTimeString()): string {
  return `Signed in to Yandex AI Studio (the token is valid until ${timeOfDay})`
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
        { text: SIGN_IN_WINDOW.lead, tone: "base" },
        { text: SIGN_IN_WINDOW.waiting(stage.timeoutMs), tone: "muted" },
      ]
    case "account":
      return [
        { text: SIGN_IN_WINDOW.account, tone: "base" },
        { text: SIGN_IN_WINDOW.cancels, tone: "muted" },
      ]
    case "choose":
      return [
        { text: SIGN_IN_WINDOW.choose, tone: "base" },
        // The window shows the ids until the names come: that is said while some name is missing.
        ...(stage.folders.some((folder) => folder.name === undefined) ? [{ text: SIGN_IN_WINDOW.names, tone: "muted" as const }] : []),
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
  lead: "A browser is open for you to sign in to Yandex AI Studio.",
  /** How long OpenCode waits, and what closing the window does. */
  waiting: (timeoutMs: number) =>
    `Finish the sign-in in the browser. OpenCode waits up to ${waitingTime(timeoutMs)}; closing this window cancels the sign-in.`,
  /** The token is there, and the folder of its account is looked for; closing the window is the way to stop waiting for it. */
  account: "The sign-in is done. The account is being loaded: the subscriptions are asked for the folder.",
  cancels: "Closing this window cancels the sign-in. Without the folder Yandex AI Studio has no models.",
  /** The attempt failed while the window was open: the reason follows, and the window stays until the user closes it. */
  failed: "The sign-in did not happen.",
  /** How to go on from the window with the reason of a failure. */
  close: "Close this window to go on. To sign in, run /yc-auth.",
  /** A request for the account failed and is asked again: the reason is above; the window stays open, and closing it cancels the sign-in. */
  retry: "The request is asked again. Closing this window cancels the sign-in.",
  /** The account has several folders: the window offers them (see `folderLines`) until the user chooses one. */
  choose: "The account has several folders. Choose the one Yandex AI Studio works with.",
  /** Shown under the list while a name is missing: the names come later, the ids are always there. */
  names: "The names come from Yandex Cloud when it answers; the ids are always there.",
  /** The keys of the list of folders in the window of the sign-in: closing the window is the way to give the sign-in up, as in the other stages. */
  picks: "↑↓ move · enter choose · esc cancels the sign-in",
} as const

/**
 * The texts of the window of `/yc-switch-folder`: the same list of folders
 * as the window of the sign-in, opened by the command in one window of
 * OpenCode; the choice holds in every window.
 */
export const FOLDER_WINDOW = {
  title: "Yandex AI Studio: switch folder",
  lead: "Choose the folder Yandex AI Studio works with. The choice holds in every window of OpenCode.",
  /** Shown while the server part asks the subscriptions. */
  loading: "Loading the folders…",
  /** Shown under the list. */
  picks: "↑↓ move · enter switch · esc keep the current folder",
  /** How to go on from a window that offers nothing (there is no sign-in, or the option names the folder). */
  close: "Close this window to go on.",
} as const

/**
 * A line of the list of folders: the text and the colour of the theme it
 * has, the folder the line is of (a click on the line chooses the folder),
 * and — on the first line of a folder — the quota of the folder at the end,
 * in the colour of the indicator, when the quota came.
 */
export interface PickerLine {
  /** The number of the folder in the list: a click on any line of a folder chooses it. */
  readonly folder: number
  readonly text: string
  readonly tone: "base" | "muted" | "selected"
  readonly tail?: { readonly text: string; readonly feedback: Feedback }
}

/** The mark of a row of the list (`❯ ` or two spaces) and the gap between the two columns: two columns each. */
const ROW_INSET = 2
const COLUMN_GAP = 2
/** Said after the folder the plugin works with now. */
const CURRENT = "  (current)"

/**
 * The text as short as `max` characters: a longer one loses its middle and
 * says so with `…`, so that both its beginning and its end stay readable. The
 * cut never splits a character that takes two code units (an emoji, say).
 */
export function shorten(text: string, max: number): string {
  const chars = Array.from(text)
  if (chars.length <= max) return text
  if (max <= 1) return chars.slice(0, Math.max(0, max)).join("")
  const head = Math.ceil((max - 1) / 2)
  const tail = Math.floor((max - 1) / 2)
  return `${chars.slice(0, head).join("")}…${chars.slice(chars.length - tail).join("")}`
}

/**
 * The folders of the account as a window offers them (`src/tui/picker.tsx`
 * draws them): two lines per folder — the name of the folder and the name
 * of its cloud, and under them their ids, in the same columns. A name that
 * did not come stands as its id, and the line of the ids is left out when
 * no name came at all. The folder under the cursor is marked with `❯`, and
 * the one the plugin works with now (`current`) is said so. The quota of a
 * folder (`usage`, when it came) stands at the end of its first line, in a
 * column of its own as soon as any folder has one, right-aligned, in the
 * colour of the indicator (`footerFeedback`); a folder without a quota
 * leaves the column empty.
 *
 * Every line is at most `width` columns, when the width is known: a line
 * that would be longer loses the middle of its names (`shorten`), the name
 * of the cloud first, and both columns keep their width for every row. The
 * ids are shortened the same way, which they meet only on a narrow terminal,
 * for they are short.
 */
export function folderLines<Folder extends FolderChoice & { readonly usage?: UsageSnapshot | null }>(
  folders: readonly Folder[],
  cursor: number,
  current: (folder: Folder) => boolean = () => false,
  width?: number,
): readonly PickerLine[] {
  const named = folders.some((folder) => folder.name !== undefined || folder.cloudName !== undefined)
  // The quotas of the folders: `null` for a folder whose quota did not come (or was not asked for).
  const quotas = folders.map((folder) => folder.usage ?? null)
  // The column of the quotas exists as soon as one folder has a quota; every row keeps room for it.
  const quotaColumn = quotas.some((usage) => usage !== null)
  const quotaWidth = Math.max(0, ...quotas.map((usage) => (usage === null ? 0 : quotaText(usage).length)))
  const marked = folders.some(current)
  // The two cells of every row of a folder: the name of the folder and of its cloud, and under them their ids.
  const cells = folders.flatMap((folder) => [
    [folder.name ?? folder.id, folder.cloudName ?? folder.cloudId],
    ...(named ? [[folder.id, folder.cloudId] as const] : []),
  ])
  const longest = (side: 0 | 1) => Math.max(0, ...cells.map((cell) => cell[side]!.length))
  // Both columns keep their width for every row, so that the rows stay alike.
  let left = longest(0)
  let right = longest(1)
  if (width !== undefined) {
    // What the two columns may take together: the width less the mark, the gap, the words that mark the current folder and the column of the quotas.
    const room = width - ROW_INSET - COLUMN_GAP - (marked ? CURRENT.length : 0) - (quotaColumn ? COLUMN_GAP + quotaWidth : 0)
    if (left + right > room) {
      // The share of the clouds: less than half of the room.
      const share = Math.floor((room * 45) / 100)
      // The names keep their width as long as the clouds fit beside them.
      if (room - left >= share) right = Math.min(right, room - left)
      else {
        // The names leave the clouds less than their share: the clouds keep the share, and the names take the rest.
        right = Math.min(right, share)
        left = Math.max(1, Math.min(left, room - right))
      }
    }
  }
  const cloud = (name: string) => `${shorten(name, right)}${quotaColumn ? " ".repeat(right - shorten(name, right).length) : ""}`
  const row = (name: string, nameOfCloud: string) => `${shorten(name, left).padEnd(left)}${" ".repeat(COLUMN_GAP)}${cloud(nameOfCloud)}`
  return folders.flatMap((folder, index) => {
    const selected = index === cursor
    // The words marking the current folder take their room in every row when the quotas follow them.
    const mark = current(folder) ? CURRENT : quotaColumn && marked ? " ".repeat(CURRENT.length) : ""
    const usage = quotas[index]!
    const lines: PickerLine[] = [
      {
        folder: index,
        text: `${selected ? "❯ " : "  "}${row(folder.name ?? folder.id, folder.cloudName ?? folder.cloudId)}${mark}${quotaColumn ? " ".repeat(COLUMN_GAP) : ""}`,
        tone: selected ? "selected" : "base",
        ...(usage !== null ? { tail: { text: quotaText(usage).padStart(quotaWidth), feedback: footerFeedback(usage) } } : {}),
      },
    ]
    if (named) lines.push({ folder: index, text: `  ${row(folder.id, folder.cloudId)}`, tone: "muted" })
    return lines
  })
}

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

/** The quota of both windows — the short one and the weekly one — as the indicator and the list of the folders show it. */
export const quotaText = (usage: UsagePercentages): string => `${usage.primaryPercent}%/${usage.secondaryPercent}%`

/** Footer text: the usage of the short and of the weekly window. */
export function footerText(usage: UsagePercentages): string {
  return `YC[${quotaText(usage)}]`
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
 * The hint on the home screen when npm has a newer version of the plugin
 * (the state `available` of `PluginUpdate`): the version is the one
 * running, as OpenCode installed it. A click on the line does what it says.
 */
export function updateHint(update: { readonly version?: string }): string {
  return `Yandex AI Studio plugin${update.version !== undefined ? ` ${update.version}` : ""} has an update. Run /yc-update`
}

/**
 * Whether the column `column` of the screen is on the `sentence` drawn in
 * the middle of a line that starts at the column `x` and is `width` columns
 * wide. The line of the hint on the home screen is as wide as the terminal,
 * and a click anywhere in it would reach its handler; the sentence alone is
 * what the click is meant for, so the handler asks this before it acts. The
 * sentence is plain Latin, so a character is a column.
 */
export function onCentredSentence(line: { readonly x: number; readonly width: number }, sentence: string, column: number): boolean {
  const from = line.x + Math.floor((line.width - sentence.length) / 2)
  return column >= from && column < from + sentence.length
}

/** What the row `Update` of the `Plugin` section says in every state of `PluginUpdate`. */
const UPDATE_STATE: Record<PluginUpdate["state"], { readonly text: string; readonly feedback?: Feedback }> = {
  available: { text: "a newer version is in npm: run /yc-update", feedback: "warning" },
  updating: { text: "OpenCode is installing a newer version now" },
  current: { text: "none reported by OpenCode" },
  local: { text: "none: the plugin runs from a directory, not from a package" },
  disabled: { text: "not looked for: the option updateCheck is off" },
  unknown: { text: "unknown: OpenCode does not list the plugin as a package or a directory", feedback: "warning" },
}

/** How the plugin was loaded, for the `Plugin` section: the package OpenCode installed, or the directory. */
const pluginSourceLines = (update: PluginUpdate): WindowLine[] => {
  if (update.state === "available" || update.state === "updating" || update.state === "current")
    return [row("Package", update.version !== undefined ? `${update.target} ${update.version}` : update.target)]
  if (update.state === "local") return [row("Directory", update.path)]
  return []
}

/**
 * Feedback of the footer: error from the warning threshold in either window,
 * success otherwise. The colour is the theme's own (see `renderStatus` in
 * `index.tsx`), so the indicator follows the theme the user has chosen.
 */
export function footerFeedback(usage: UsagePercentages): Feedback {
  const exhausted = usage.primaryPercent >= QUOTA_WARN_PERCENT || usage.secondaryPercent >= QUOTA_WARN_PERCENT
  return exhausted ? "error" : "success"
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
  /**
   * The key of the action of the window that a click on the line does, when
   * it does one (the `bind` of a `WindowAction`, `src/tui/window.tsx`); absent
   * for a line a click does nothing for.
   */
  readonly action?: string
}

const heading = (text: string): WindowLine => ({ kind: "heading", label: "", text })
const row = (label: string, text: string, feedback?: Feedback, action?: string): WindowLine => ({
  kind: "row",
  label,
  text,
  feedback,
  ...(action !== undefined ? { action } : {}),
})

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
const FOLDER_SOURCE: Record<string, string> = { option: "from the options", subscriptions: "from the subscription" }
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
  account: { text: "open: the account of the token is being loaded" },
  choose: { text: "open: a folder of the account is to be chosen" },
  retry: { text: "open: a request for the account is asked again", feedback: "warning" },
  error: { text: "open: the reason of a failure is shown", feedback: "error" },
}
/** What the sign-in keeps between its attempts. */
const oauthLines = (token: DebugReport["token"], now: number): WindowLine[] => [
  ...(token.refresh !== undefined ? [row("Refresh token", REFRESH_TOKEN[token.refresh]?.text ?? "unknown", REFRESH_TOKEN[token.refresh]?.feedback)] : []),
  ...(token.refreshedAt !== undefined ? [row("Last refresh", agoText(token.refreshedAt, now))] : []),
  ...(token.key !== undefined ? [row("Sign-in key", SIGN_IN_KEY[token.key]?.text ?? "unknown", SIGN_IN_KEY[token.key]?.feedback)] : []),
]

/**
 * How many browser sign-ins in a row ended without a sign-in, against the
 * limit at which the plugin stops asking by itself. A count from the first
 * one on is a warning: the browser will open again by itself. The limit is
 * an error: the sign-in is asked for by the `/yc-auth` command only.
 */
const signInsRow = (used: number): WindowLine => {
  const count = `${used} of ${SIGN_IN_ATTEMPTS_LIMIT} in a row ended without a sign-in`
  return used >= SIGN_IN_ATTEMPTS_LIMIT
    ? row("Browser sign-ins", `${count}: the plugin will not ask by itself`, "error")
    : row("Browser sign-ins", count, used > 0 ? "warning" : undefined)
}

/** The row of the quota when there is none: the reason, when the plugin knows it. */
const quotaMissingRow = (reason: string | undefined): WindowLine => row("Quota", reason === undefined ? "not fetched yet" : `not fetched: ${reason}`)
/** An option as the window shows it; an option switched off with `null` (as `yandexCloudEndpoint`) is named `off`. */
const optionText = (value: unknown): string =>
  value === null ? "off" : typeof value === "string" ? value : JSON.stringify(value)

/** Why the indicators of the plugin are shown, as the window of `/yc-debug` says it. */
const INDICATORS_SHOWN: Record<ShownBecause, string> = {
  "home screen": "shown: the home screen",
  "model of the plugin": "shown: a model of this provider is selected in the prompt",
  "no models": "shown: OpenCode has no models",
}
/** Why they are hidden. */
const INDICATORS_HIDDEN: Record<HiddenBecause, string> = {
  "another screen": "hidden: this is neither the home screen nor a session",
  "model of another provider": "hidden: a model of another provider is selected in the prompt",
  "models not known yet": "hidden: OpenCode has not told its models yet",
  "no model selected": "hidden: no model is selected in the prompt",
}
/**
 * The decision about the indicators of the plugin (`indicatorVisibility` in
 * `visibility.ts`) as the row `Indicators` of the window of `/yc-debug` says
 * it. The decision belongs to the interface part — it follows the screen —
 * so the row comes from the interface part and not from the report of the
 * server part.
 */
export function indicatorsText(visibility: Visibility): string {
  return visibility.shown ? INDICATORS_SHOWN[visibility.because] : INDICATORS_HIDDEN[visibility.because]
}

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
 *
 * `visibility` is the decision of the interface part about its indicators on
 * the screen that is on (`indicatorVisibility`); with it the window says
 * whether they are shown and why. The interface part always knows it; without
 * it — the report alone — the row is left out.
 */
export function debugLines(report: DebugReport, now = Date.now(), visibility?: Visibility): WindowLine[] {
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
    // The plugin takes the folder from an option or from the subscriptions.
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
    ...(usage === null ? [quotaMissingRow(report.usageError)] : [
          row("Plan", usage.planType),
          row("Windows", `5h ${usage.primaryPercent}% · 7d ${usage.secondaryPercent}%`, usageFeedback),
        ]),
    heading("Token"),
    row("State", state.text, state.feedback),
    // Why there is no sign-in, whole: the reason may be several lines, kept here as one.
    ...(token.error !== undefined ? [row("Error", token.error.replace(/\s+/g, " ").trim(), "error")] : []),
    // The stage of the window of the sign-in, as the storage of the plugin holds it: the same in every window of OpenCode.
    ...(token.window !== undefined ? [row("Sign-in window", SIGN_IN_WINDOW_STAGE[token.window]?.text ?? "unknown", SIGN_IN_WINDOW_STAGE[token.window]?.feedback)] : []),
    ...(token.expiresAt !== undefined ? [row("Valid until", timeText(token.expiresAt))] : []),
    ...(token.preview !== undefined ? [row("Token", token.preview)] : []),
    ...oauthLines(token, now),
    // The count of the browser sign-ins that ended without a sign-in is shared by every window of OpenCode.
    // (A server part of an older version does not send it: the count is shown as empty then.)
    signInsRow(token.browserSignIns ?? 0),
    heading("Models"),
    row("Total", `${models.total}: ${models.configured} from the options, ${models.remote} from the API`),
    row("List", listText(models, now), models.remote === 0 ? "warning" : undefined),
    // The model new sessions start on: the one the plugin gave to the agents without a model of their own; with the
    // option `defaultModel` off the row says so, instead of the model.
    ...(models.defaultModel !== undefined
      ? [row("Default model", models.defaultModel)]
      : models.defaultModelError !== undefined
        ? [row("Default model", models.defaultModelError)]
        : []),
    // Whether the indicators are shown follows the model that is selected, so the decision stands with the models.
    ...(visibility !== undefined ? [row("Indicators", indicatorsText(visibility))] : []),
    // The plugin itself: the version of this copy, how it was loaded, and what OpenCode told about a newer version.
    heading("Plugin"),
    row("Version", report.plugin.version),
    ...pluginSourceLines(report.plugin.update),
    row("Update", UPDATE_STATE[report.plugin.update.state].text, UPDATE_STATE[report.plugin.update.state].feedback),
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
export function debugText(report: DebugReport, now = Date.now(), visibility?: Visibility): string {
  return linesText(debugLines(report, now, visibility))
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
    // The page where the subscriptions are managed: the key opens it in the browser, and so does a click on the row.
    row("Subscriptions", `manage in the browser (${MANAGE_KEY})`, undefined, MANAGE_KEY),
  ]
}

/** The key of the window of `/yc-usage` that opens the page of the subscriptions in the browser. */
export const MANAGE_KEY = "m"

/** The window of `/yc-usage` as plain text, for `copy c`: the lines, then the address of the page of the subscriptions. */
export function usageText(result: UsageRefresh, now = Date.now()): string {
  const lines = linesText(usageLines(result, now))
  return result.usage === null ? lines : `${lines}\nSubscriptions page: ${SUBSCRIPTIONS_URL}`
}

// ---- the `/yc-analytics` window ----

/** The key of the window of `/yc-analytics` that asks the counters anew: they change while the window is open. */
export const REFRESH_KEY = "r"

/** The directory with the home of the user in place of its path: `~/…` reads shorter than `/home/<user>/…`, and the worktrees are long. */
export function shortDirectory(directory: string, home: string | undefined): string {
  return home !== undefined && home !== "" && (directory === home || directory.startsWith(`${home}/`))
    ? `~${directory.slice(home.length)}`
    : directory
}

/** The counts of one type of event on one line: the names of the types are as long as the longest of them, so the counts are in a column. */
const typeLines = (record: AnalyticsRecord): WindowLine[] => {
  const width = Math.max(0, ...record.byType.map((count) => count.type.length))
  return record.byType.map((count) => row("", `  ${count.type.padEnd(width)}   ${count.events} events · ${count.sent} sent`))
}

/** Why an event was not sent, as the window says it under the counts, when there are such events. */
const notSentLines = (record: AnalyticsRecord): WindowLine[] => [
  ...(record.pending > 0 ? [row("", "  waiting: sent with the next batch, once there is a token and a folder")] : []),
  ...(record.failed > 0 ? [row("", "  failed: the server or the network did not take the batch, twice")] : []),
  ...(record.rejected > 0 ? [row("", "  rejected: the server took the request, but fewer events than the batch held")] : []),
  ...(record.dropped > 0 ? [row("", "  dropped: never sent — the queue was full, an event waited over an hour, or the plugin was unloaded")] : []),
]

/**
 * The lines of the window of `/yc-analytics`: whether the events are sent,
 * what became of the events of the directory the window is open in, and the
 * records of the other directories as the storage of the plugin holds them.
 * Counts alone: the answer of the server part has nothing of what an event
 * was made of. What the events hold is written in `ANALYTICS.md`.
 *
 * A count of events that did not reach the server is a warning or an error:
 * failed and rejected are errors (the server did not take them), dropped is
 * a warning (they were lost on the way). Waiting is the normal state of an
 * event that was just made. The directory of the home of the user is shown
 * as `~` when `home` is given: the paths of the worktrees are long, and the
 * window is not.
 */
export function analyticsLines(report: AnalyticsReport, now = Date.now(), home?: string): WindowLine[] {
  const current = report.current
  return [
    heading("Analytics"),
    row("State", report.enabled ? "on" : "off: the option analytics"),
    heading("This directory"),
    ...(current === null
      ? [row("", "nothing is counted: the events are not sent")]
      : [
          row("Directory", shortDirectory(current.directory, home)),
          row("Events", `${current.events}`),
          row("Sent", `${current.sent}`, current.sent > 0 ? "success" : undefined),
          row("Waiting", `${current.pending}`),
          row("Failed", `${current.failed}`, current.failed > 0 ? "error" : undefined),
          row("Rejected", `${current.rejected}`, current.rejected > 0 ? "error" : undefined),
          row("Dropped", `${current.dropped}`, current.dropped > 0 ? "warning" : undefined),
          // The time of the last change and the counts by type say something only once an event was made.
          ...(current.events > 0 ? [row("Updated", agoText(current.at, now)), ...typeLines(current)] : []),
          ...notSentLines(current),
        ]),
    heading("Other directories"),
    // The records are kept by every copy for itself; the copy that answers reads the others from the storage.
    ...(report.error !== undefined
      ? [row("", `could not be read: ${report.error}`, "error")]
      : report.others.length === 0
        ? [row("", "none")]
        : report.others.flatMap((other) => [
            row("", `${shortDirectory(other.directory, home)} (process ${other.pid}, updated ${agoText(other.at, now)})`),
            row(
              "",
              `  events ${other.events} · sent ${other.sent} · waiting ${other.pending} · failed ${other.failed} · rejected ${other.rejected} · dropped ${other.dropped}`,
              other.failed + other.rejected > 0 ? "error" : other.dropped > 0 ? "warning" : undefined,
            ),
          ])),
  ]
}

/** The window of `/yc-analytics` as plain text, for `copy c`. */
export function analyticsText(report: AnalyticsReport, now = Date.now(), home?: string): string {
  return linesText(analyticsLines(report, now, home))
}
