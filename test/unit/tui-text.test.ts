import { describe, expect, test } from "bun:test"
import { shortModelName } from "../../src/index.js"
import { QUOTA_WARN_PERCENT } from "../../src/rpc.js"
import {
  authSucceededMessage,
  authWaitingMessage,
  footerFeedback,
  footerText,
  limitReachedMessage,
  quotaWarningMessage,
} from "../../src/tui-text.js"

const usage = (primaryPercent: number, secondaryPercent = 0) => ({ primaryPercent, secondaryPercent })

describe("auth toasts", () => {
  test("waiting for the browser login names the profile and the time limit", () => {
    expect(authWaitingMessage("sandbox", 5 * 60_000)).toBe(
      "Требуется вход в Yandex Cloud (профиль «sandbox»): откройте браузер и авторизуйтесь. Ждём до 5 мин.",
    )
    expect(authWaitingMessage(undefined, 90_000)).toBe(
      "Требуется вход в Yandex Cloud (профиль по умолчанию): откройте браузер и авторизуйтесь. Ждём до 2 мин.",
    )
  })

  test("success shows the time of day the token is valid until", () => {
    expect(authSucceededMessage(0, "12:34:56")).toBe("IAM-токен обновлён (до 12:34:56)")
    const expiresAt = new Date(2026, 11, 9, 14, 30).getTime()
    expect(authSucceededMessage(expiresAt)).toBe(`IAM-токен обновлён (до ${new Date(expiresAt).toLocaleTimeString()})`)
  })
})

describe("usage toasts", () => {
  test("an exhausted limit names both windows", () => {
    expect(limitReachedMessage(usage(100, 57))).toBe("Лимит подписки исчерпан (100% окна 5ч / 57% недели)")
  })

  test("the warning names the short window", () => {
    expect(quotaWarningMessage(usage(83))).toBe("Квота почти исчерпана: 83% окна 5ч")
  })
})

describe("footer", () => {
  test("shows both windows", () => {
    expect(footerText(usage(28, 34))).toBe("YC[28%/34%]")
  })

  test("shows an error from the warning threshold in either window, success otherwise", () => {
    expect(footerFeedback(usage(QUOTA_WARN_PERCENT - 1, QUOTA_WARN_PERCENT - 1))).toBe("success")
    expect(footerFeedback(usage(QUOTA_WARN_PERCENT, 0))).toBe("error")
    expect(footerFeedback(usage(0, QUOTA_WARN_PERCENT))).toBe("error")
  })
})

describe("shortModelName", () => {
  test.each([
    ["gpt://b1gfolder00000000000/glm-5.4/latest", "glm-5.4"],
    ["gpt://b1gfolder00000000000/text-embeddings/deprecated", "text-embeddings/deprecated"],
    ["https://example.com/v1/models", "v1/models"],
    ["plain-model", "plain-model"],
  ])("%s → %s", (id, expected) => {
    expect(shortModelName(id)).toBe(expected)
  })

  test("an empty result falls back to the id", () => {
    expect(shortModelName("gpt://folder/")).toBe("gpt://folder/")
    // Only the trailing `/latest` of a full id is removed.
    expect(shortModelName("gpt://folder/latest")).toBe("latest")
  })
})
