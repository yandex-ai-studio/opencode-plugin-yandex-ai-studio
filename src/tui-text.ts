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
  const whom = profile ? `профиль «${profile}»` : "профиль по умолчанию"
  return `Требуется вход в Yandex Cloud (${whom}): откройте браузер и авторизуйтесь. Ждём до ${minutes} мин.`
}

/** The token was refreshed; valid until the given time of day. */
export function authSucceededMessage(expiresAt: number, timeOfDay = new Date(expiresAt).toLocaleTimeString()): string {
  return `IAM-токен обновлён (до ${timeOfDay})`
}

export function limitReachedMessage(usage: UsagePercentages): string {
  return `Лимит подписки исчерпан (${usage.primaryPercent}% окна 5ч / ${usage.secondaryPercent}% недели)`
}

export function quotaWarningMessage(usage: UsagePercentages): string {
  return `Квота почти исчерпана: ${usage.primaryPercent}% окна 5ч`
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
  options: {
    readonly limitMs?: number
    readonly pausesMs?: readonly number[]
    readonly sleep?: (ms: number) => Promise<void>
    readonly now?: () => number
    readonly alive?: () => boolean
  } = {},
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

const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
const DAY_MS = 24 * HOUR_MS

/** A duration as a person reads it: "10 с", "5 мин", "12 ч". */
export function durationText(ms: number): string {
  if (ms % DAY_MS === 0) return `${ms / DAY_MS} д`
  if (ms % HOUR_MS === 0) return `${ms / HOUR_MS} ч`
  if (ms % MINUTE_MS === 0) return `${ms / MINUTE_MS} мин`
  return `${Math.round(ms / 1_000)} с`
}

/** When something happened: "только что", "5 мин назад", "3 ч назад". */
export function agoText(at: number, now = Date.now()): string {
  const age = Math.max(0, now - at)
  if (age < MINUTE_MS) return "только что"
  if (age < HOUR_MS) return `${Math.floor(age / MINUTE_MS)} мин назад`
  if (age < DAY_MS) return `${Math.floor(age / HOUR_MS)} ч назад`
  return `${Math.floor(age / DAY_MS)} дн назад`
}

/** One line of the `/yc-debug` window: a heading, or a named value. */
export interface DebugLine {
  readonly kind: "heading" | "row"
  /** The name of the value; empty for a heading. */
  readonly label: string
  readonly text: string
  /** The colour of the value; undefined is the plain text colour. */
  readonly feedback?: Feedback
}

const heading = (text: string): DebugLine => ({ kind: "heading", label: "", text })
const row = (label: string, text: string, feedback?: Feedback): DebugLine => ({ kind: "row", label, text, feedback })

const TOKEN_STATE: Record<string, { text: string; feedback: Feedback }> = {
  valid: { text: "действует", feedback: "success" },
  refreshing: { text: "обновляется", feedback: "warning" },
  interactive: { text: "ждёт входа в браузере", feedback: "warning" },
  expired: { text: "истёк", feedback: "error" },
  missing: { text: "нет", feedback: "error" },
  failed: { text: "не получен", feedback: "error" },
}
const TOKEN_STATE_DEFAULT = { text: "неизвестно", feedback: "warning" as Feedback }
const FOLDER_SOURCE: Record<string, string> = { option: "из опций", yc: "из профиля yc", subscriptions: "из подписки" }
const timeText = (at: number) => new Date(at).toLocaleString()
const optionText = (value: unknown): string => (typeof value === "string" ? value : JSON.stringify(value))

/**
 * An endpoint for the window: the part after the base address when the
 * endpoint is under it, the whole address otherwise, "выключен" when off.
 */
function endpointText(baseURL: string, value: string | null, off = "выключен"): string {
  if (value === null) return off
  const base = baseURL.replace(/\/+$/, "")
  return value.startsWith(`${base}/`) ? value.slice(base.length) : value
}

const listText = (models: DebugReport["models"], now: number) =>
  models.remote === 0
    ? "пуст"
    : `${models.fromSavedList ? "сохранённый от прошлого запуска" : "свежий ответ API"}${
        models.remoteCheckedAt === undefined ? "" : `, проверен ${agoText(models.remoteCheckedAt, now)}`
      }`

/** The lines of the `/yc-debug` window, in the order they are shown. */
export function debugLines(report: DebugReport, now = Date.now()): DebugLine[] {
  const { settings, token, models } = report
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
    heading("Загруженные настройки"),
    ...(entries.length === 0
      ? [row("", "нет: плагин работает со значениями по умолчанию")]
      : entries.map(([name, value]) => row(name, optionText(value)))),
    heading("Как плагин их понял"),
    row("Провайдер", `${settings.providerID} («${settings.providerName}»)`),
    ...(settings.profile !== undefined ? [row("Профиль yc", settings.profile)] : []),
    row("Адрес API", settings.baseURL),
    row(
      "folder",
      settings.folderId === undefined
        ? "не найден"
        : `${settings.folderId} (${FOLDER_SOURCE[settings.folderSource ?? ""] ?? "источник неизвестен"})`,
      settings.folderId === undefined ? "warning" : undefined,
    ),
    row("Программа yc", settings.ycBin),
    row(
      "Листинги моделей",
      `каталог ${endpointText(settings.baseURL, settings.modelsCodexEndpoint)} · список ${endpointText(settings.baseURL, settings.modelsEndpoint)}`,
    ),
    row(
      "Подписки и квота",
      `подписки ${endpointText(settings.baseURL, settings.subscriptionsEndpoint, "выключены")} · квота ${endpointText(settings.baseURL, settings.usageEndpoint)}`,
    ),
    row("Кэш списка", `${durationText(settings.modelsCacheMs)}, проверка каждые ${durationText(settings.refreshIntervalMs)}`),
    row(
      "Таймауты",
      `тихий вход ${durationText(settings.quietTimeoutMs)} · вход в браузере ${durationText(settings.interactiveTimeoutMs)} · срок токена ${durationText(settings.tokenTtlMs)} · запас ${durationText(settings.safetyMs)}`,
    ),
    heading("Токен"),
    row("Состояние", token.refreshing && token.state !== "refreshing" ? `${state.text}, обновляется` : state.text, state.feedback),
    ...(token.expiresAt !== undefined ? [row("Действует до", timeText(token.expiresAt))] : []),
    ...(token.preview !== undefined ? [row("Токен", token.preview)] : []),
    heading("Модели"),
    row("Всего", `${models.total}: из опций ${models.configured}, из API ${models.remote}`),
    row("Список", listText(models, now), models.remote === 0 ? "warning" : undefined),
    heading("Квота"),
    ...(usage === null
      ? [row("", "ещё нет")]
      : [
          row("План", usage.planType),
          row("Окна", `5ч ${usage.primaryPercent}% · 7д ${usage.secondaryPercent}%`, usageFeedback),
        ]),
  ]
}
