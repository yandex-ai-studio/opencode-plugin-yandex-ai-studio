import { QUOTA_WARN_PERCENT } from "./rpc.js"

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
