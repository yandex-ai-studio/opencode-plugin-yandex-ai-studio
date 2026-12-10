import { describe, expect, test } from "bun:test"
import { shortModelName } from "../../src/index.js"
import { QUOTA_WARN_PERCENT, type DebugReport } from "../../src/rpc.js"
import {
  agoText,
  authSucceededMessage,
  authWaitingMessage,
  debugLines,
  durationText,
  footerFeedback,
  footerText,
  limitReachedMessage,
  quotaWarningMessage,
  withRetries,
  DEBUG_RETRY_LIMIT_MS,
  DEBUG_RETRY_PAUSES_MS,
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

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

/** The parts of a report that a test changes; a part is changed as a whole or by some of its fields. */
type Changes = { [K in keyof DebugReport]?: Partial<DebugReport[K]> }

/** A report of the `debug` method with the common values; tests change what they need. */
function report(changes: Changes = {}): DebugReport {
  const full: DebugReport = {
    options: { baseURL: "https://api.example/v1/", folderId: "b1gfolder00000000000", profile: "sandbox" },
    settings: {
      providerID: "yandex-ai-studio",
      providerName: "Yandex AI Studio",
      baseURL: "https://api.example/v1/",
      profile: "sandbox",
      ycBin: "yc",
      folderId: "b1gfolder00000000000",
      folderSource: "option",
      modelsCodexEndpoint: "https://api.example/v1/models-codex",
      modelsEndpoint: "https://api.example/v1/models",
      subscriptionsEndpoint: "https://other.example/subscriptions",
      usageEndpoint: "https://api.example/v1/api/codex/usage",
      modelsCacheMs: 10 * MINUTE,
      refreshIntervalMs: 30 * MINUTE,
      quietTimeoutMs: 10_000,
      interactiveTimeoutMs: 5 * MINUTE,
      tokenTtlMs: 12 * HOUR,
      safetyMs: HOUR,
    },
    token: { state: "valid", refreshing: false, expiresAt: Date.UTC(2026, 11, 10, 15, 30), preview: "t0ken-…(31)" },
    models: { total: 13, configured: 2, remote: 11, fromSavedList: false, remoteCheckedAt: Date.now() - 5 * MINUTE },
    usage: { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false },
  }
  return {
    ...full,
    ...changes,
    settings: { ...full.settings, ...changes.settings },
    token: { ...full.token, ...changes.token },
    models: { ...full.models, ...changes.models },
  } as DebugReport
}

/** `label → text` of the rows at a given time; a heading becomes `# text`. */
const rowsAt = (value: DebugReport, now = Date.UTC(2026, 11, 10, 12)) =>
  Object.fromEntries(debugLines(value, now).map((line) => [line.kind === "heading" ? `# ${line.text}` : line.label, line.text]))
/** The same with the common time of these tests. */
const rows = (value: DebugReport) => rowsAt(value, Date.UTC(2026, 11, 10, 12))

/** `label → feedback` of the rows that have one. */
const colours = (value: DebugReport) =>
  Object.fromEntries(
    debugLines(value)
      .filter((line) => line.feedback !== undefined)
      .map((line) => [line.label, line.feedback]),
  )

describe("the /yc-debug window", () => {
  test("shows the options, then what the plugin made of them, the token, the models and the usage", () => {
    const lines = rows(report())
    expect(Object.keys(lines).filter((key) => key.startsWith("# "))).toEqual([
      "# Загруженные настройки",
      "# Как плагин их понял",
      "# Токен",
      "# Модели",
      "# Квота",
    ])
    expect(lines).toMatchObject({
      baseURL: "https://api.example/v1/",
      folderId: "b1gfolder00000000000",
      profile: "sandbox",
    })
    expect(lines).toMatchObject({
      Провайдер: "yandex-ai-studio («Yandex AI Studio»)",
      "Адрес API": "https://api.example/v1/",
      folder: "b1gfolder00000000000 (из опций)",
      "Программа yc": "yc",
      "Кэш списка": "10 мин, проверка каждые 30 мин",
      Таймауты: "тихий вход 10 с · вход в браузере 5 мин · срок токена 12 ч · запас 1 ч",
      Состояние: "действует",
      Токен: "t0ken-…(31)",
      Всего: "13: из опций 2, из API 11",
      План: "enterprise",
      Окна: "5ч 29% · 7д 35%",
    })
    // The token is drawn by its beginning only.
    expect(lines["Токен"]).toBe("t0ken-…(31)")
    // Nothing stands out in this report: the only coloured row is the token state.
    expect(colours(report())).toEqual({ Состояние: "success" })
  })

  test("an endpoint under the base address is shown by its path, another one by its address, a switched-off one by name", () => {
    const lines = rows(report())
    expect(lines["Листинги моделей"]).toBe("каталог /models-codex · список /models")
    expect(lines["Подписки и квота"]).toBe("подписки https://other.example/subscriptions · квота /api/codex/usage")
    expect(
      rows(report({ settings: { modelsCodexEndpoint: null, modelsEndpoint: null, subscriptionsEndpoint: null } }))[
        "Подписки и квота"
      ],
    ).toBe("подписки выключены · квота /api/codex/usage")
  })

  test("says so when no options are set and shows a list of several values as JSON", () => {
    expect(debugLines(report({ options: {} }))[1]).toMatchObject({ kind: "row", label: "", text: "нет: плагин работает со значениями по умолчанию" })
    const withList = rows(report({ options: { modelPrefixes: ["gpt://"], usageEndpoint: null } }))
    expect(withList.modelPrefixes).toBe('["gpt://"]')
    expect(withList.usageEndpoint).toBe("null")
  })

  test("the token state is named and coloured by its meaning", () => {
    expect(colours(report({ token: { state: "refreshing", refreshing: true } }))).toMatchObject({ Состояние: "warning" })
    expect(rows(report({ token: { state: "refreshing", refreshing: true } })).Состояние).toBe("обновляется")
    expect(colours(report({ token: { state: "missing", refreshing: false } }))).toMatchObject({ Состояние: "error" })
    expect(rows(report({ token: { state: "missing", refreshing: false, preview: undefined } }))).not.toHaveProperty("Токен")
    // A refresh running under a state of its own is named by both.
    expect(rows(report({ token: { state: "valid", refreshing: true } })).Состояние).toBe("действует, обновляется")
  })

  test("a folder that is not found, an empty model list and a used-up quota stand out", () => {
    const noFolder = report({ settings: { folderId: undefined, folderSource: undefined } })
    expect(rows(noFolder).folder).toBe("не найден")
    expect(colours(noFolder).folder).toBe("warning")

    const empty = report({ models: { total: 0, configured: 0, remote: 0, fromSavedList: false, remoteCheckedAt: undefined } })
    expect(rows(empty).Список).toBe("пуст")
    expect(colours(empty).Список).toBe("warning")

    expect(colours(report({ usage: { planType: "pro", primaryPercent: QUOTA_WARN_PERCENT, secondaryPercent: 0, limitReached: false } })).Окна).toBe("warning")
    expect(colours(report({ usage: { planType: "pro", primaryPercent: 100, secondaryPercent: 0, limitReached: true } })).Окна).toBe("error")
  })

  test("a saved model list and the time of the last check are named", () => {
    const now = Date.UTC(2026, 11, 10, 12)
    const saved = rowsAt(report({ models: { fromSavedList: true, remoteCheckedAt: now - 3 * DAY } }), now)
    expect(saved.Список).toBe("сохранённый от прошлого запуска, проверен 3 дн назад")
    const fresh = report({ models: { remoteCheckedAt: now - 30_000 } })
    expect(rowsAt(fresh, now).Список).toBe("свежий ответ API, проверен только что")
    expect(rowsAt(fresh, now + HOUR).Список).toBe("свежий ответ API, проверен 1 ч назад")
  })

  test("says when the usage has not been fetched yet", () => {
    const lines = rows(report({ usage: null }))
    expect(lines[""]).toBe("ещё нет")
    expect(lines).not.toHaveProperty("Окна")
  })
})

describe("durationText and agoText", () => {
  test.each([
    [1_500, "2 с"],
    [10_000, "10 с"],
    [90_000, "90 с"],
    [10 * MINUTE, "10 мин"],
    [5 * MINUTE, "5 мин"],
    [12 * HOUR, "12 ч"],
    [7 * DAY, "7 д"],
  ])("%i ms → %s", (ms, expected) => {
    expect(durationText(ms)).toBe(expected)
  })

  test.each([
    [0, "только что"],
    [59_000, "только что"],
    [5 * MINUTE, "5 мин назад"],
    [3 * HOUR, "3 ч назад"],
    [2 * DAY, "2 дн назад"],
  ])("%i ms ago → %s", (age, expected) => {
    expect(agoText(Date.now() - age, Date.now())).toBe(expected)
  })
})

describe("withRetries: the window of /yc-debug asks again", () => {
  /** A clock and a sleep that advance the clock instead of waiting. */
  function harness() {
    let clock = 0
    const pauses: number[] = []
    const sleep = async (ms: number) => {
      pauses.push(ms)
      clock += ms
    }
    return { pauses, sleep, now: () => clock, advance: (ms: number) => (clock += ms) }
  }

  test("does not ask again when the first attempt succeeds", async () => {
    const h = harness()
    const result = await withRetries(async () => "value", { sleep: h.sleep, now: h.now })
    expect(result).toEqual({ ok: true, value: "value" })
    expect(h.pauses).toEqual([])
  })

  test("asks again with a growing pause until the server part answers", async () => {
    const h = harness()
    let calls = 0
    const result = await withRetries(
      async () => {
        calls++
        if (calls < 4) throw new Error("no answer yet")
        return "value"
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: true, value: "value" })
    expect(calls).toBe(4)
    expect(h.pauses).toEqual([250, 500, 1_000])
  })

  test("gives up after the limit and returns the last error", async () => {
    const h = harness()
    let calls = 0
    const result = await withRetries(
      async () => {
        calls++
        throw new Error(`failure ${calls}`)
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: `failure ${calls}` })
    // No pause reaches past the limit.
    expect(h.pauses.at(-1)).toBe(DEBUG_RETRY_PAUSES_MS.at(-1))
    expect(h.pauses.reduce((sum, ms) => sum + ms, 0) + DEBUG_RETRY_PAUSES_MS.at(-1)!).toBeGreaterThan(DEBUG_RETRY_LIMIT_MS)
    expect(h.pauses.reduce((sum, ms) => sum + ms, 0)).toBeLessThanOrEqual(DEBUG_RETRY_LIMIT_MS)
  })

  test("the time the attempts themselves take counts toward the limit", async () => {
    const h = harness()
    // Each attempt takes 9 s to fail.
    const result = await withRetries(
      async () => {
        h.advance(9_000)
        throw new Error("timeout")
      },
      { sleep: h.sleep, now: h.now },
    )
    expect(result).toEqual({ ok: false, error: "timeout" })
    // Two more attempts start, the third would run past the limit.
    expect(h.pauses).toEqual([250, 500])
  })

  test("stops asking as soon as the window is closed", async () => {
    const h = harness()
    let alive = true
    let calls = 0
    const result = await withRetries(
      async () => {
        calls++
        alive = false
        throw new Error("no answer")
      },
      { sleep: h.sleep, now: h.now, alive: () => alive },
    )
    expect(result).toEqual({ ok: false, error: "no answer" })
    expect(calls).toBe(1)
    expect(h.pauses).toEqual([])
  })
})
