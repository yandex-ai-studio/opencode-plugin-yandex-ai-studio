import { describe, expect, test } from "bun:test"
import { shortModelName } from "../../src/index.js"
import { QUOTA_WARN_PERCENT, type DebugReport } from "../../src/rpc.js"
import {
  agoText,
  authSucceededMessage,
  authWaitingMessage,
  debugLines,
  debugText,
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

const NOW = Date.UTC(2026, 11, 10, 12)

/** A report of the `debug` method with the common values; tests change what they need. */
function report(changes: Changes = {}): DebugReport {
  const full: DebugReport = {
    options: {
      baseURL: "https://api.example/v1/",
      folderId: "b1gfolder00000000000",
      profile: "sandbox",
      usageEndpoint: null,
      modelPrefixes: ["gpt://"],
    },
    folder: { id: "b1gfolder00000000000", source: "option" },
    token: { state: "valid", refreshing: false, expiresAt: Date.UTC(2026, 11, 10, 15, 30), preview: "t0ken-…(31)" },
    models: { total: 13, configured: 2, remote: 11, fromSavedList: false, remoteCheckedAt: NOW - 5 * MINUTE },
    usage: { planType: "enterprise", primaryPercent: 29, secondaryPercent: 35, limitReached: false },
  }
  return {
    ...full,
    ...changes,
    folder: changes.folder === undefined ? full.folder : changes.folder,
    token: { ...full.token, ...changes.token },
    models: { ...full.models, ...changes.models },
  } as DebugReport
}

/** `label → text` of the rows at the common time; a heading becomes `# text`. */
const rows = (value: DebugReport) =>
  Object.fromEntries(
    debugLines(value, NOW).map((line) => [line.kind === "heading" ? `# ${line.text}` : line.label, line.text]),
  )

/** `label → feedback` of the rows that have one. */
const colours = (value: DebugReport) =>
  Object.fromEntries(
    debugLines(value, NOW)
      .filter((line) => line.feedback !== undefined)
      .map((line) => [line.label, line.feedback]),
  )

describe("the /yc-debug window", () => {
  test("shows the options, then the folder, the token, the models and the usage", () => {
    const lines = rows(report())
    expect(Object.keys(lines).filter((key) => key.startsWith("# "))).toEqual([
      "# Загруженные настройки",
      "# folder",
      "# Токен",
      "# Модели",
      "# Квота",
    ])
    // Every option as it came: strings as they are, a list as JSON, a switched-off endpoint by name.
    expect(lines).toMatchObject({
      baseURL: "https://api.example/v1/",
      folderId: "b1gfolder00000000000",
      profile: "sandbox",
      usageEndpoint: "выключено",
      modelPrefixes: '["gpt://"]',
    })
    // Nothing else repeats the options.
    expect(Object.keys(lines)).not.toContain("Адрес API")
    expect(Object.keys(lines)).not.toContain("Провайдер")

    expect(lines[""]).toBe("b1gfolder00000000000 (из опций)")
    expect(lines).toMatchObject({
      Состояние: "действует",
      "Начало токена": "t0ken-…(31)",
      Всего: "13: из опций 2, из API 11",
      "Список": "свежий ответ API, проверен 5 мин назад",
      План: "enterprise",
      Окна: "5ч 29% · 7д 35%",
    })
  })

  test("says so when no options are set", () => {
    const lines = debugLines(report({ options: {} }), NOW)
    expect(lines[0]).toMatchObject({ kind: "heading", text: "Загруженные настройки" })
    expect(lines[1]).toMatchObject({ kind: "row", label: "", text: "нет: плагин работает со значениями по умолчанию" })
  })

  test("names where the folder came from, and when it is not found", () => {
    expect(rows(report({ folder: { id: "b1g", source: "yc" } }))[""]).toBe("b1g (из профиля yc)")
    expect(rows(report({ folder: { id: "b1g", source: "subscriptions" } }))[""]).toBe("b1g (из подписки)")
    const none = report({ folder: null })
    expect(rows(none)[""]).toBe("не найден")
    expect(colours(none)[""]).toBe("warning")
  })

  test("the token state is named and coloured by its meaning; the token by its beginning only", () => {
    expect(colours(report())).toEqual({ Состояние: "success" })
    expect(rows(report({ token: { state: "refreshing", refreshing: true } })).Состояние).toBe("обновляется")
    expect(colours(report({ token: { state: "refreshing", refreshing: true } })).Состояние).toBe("warning")
    expect(rows(report({ token: { state: "expired" } })).Состояние).toBe("истёк")
    const missing = report({ token: { state: "missing", refreshing: false, preview: undefined, expiresAt: undefined } })
    expect(rows(missing).Состояние).toBe("нет")
    expect(colours(missing).Состояние).toBe("error")
    expect(rows(missing)).not.toHaveProperty("Начало токена")
    expect(rows(missing)).not.toHaveProperty("Действует до")
  })

  test("an empty model list and a used-up quota stand out", () => {
    const empty = report({ models: { total: 0, configured: 0, remote: 0, fromSavedList: false, remoteCheckedAt: undefined } })
    expect(rows(empty).Список).toBe("пуст")
    expect(colours(empty).Список).toBe("warning")
    // Nothing stands out in the common report besides the token state.
    expect(Object.keys(colours(report()))).toEqual(["Состояние"])
    const warn = report({ usage: { planType: "pro", primaryPercent: QUOTA_WARN_PERCENT, secondaryPercent: 0, limitReached: false } })
    expect(colours(warn).Окна).toBe("warning")
    const reached = report({ usage: { planType: "pro", primaryPercent: 100, secondaryPercent: 0, limitReached: true } })
    expect(colours(reached).Окна).toBe("error")
  })

  test("a saved model list and the time of the last check are named", () => {
    const saved = report({ models: { fromSavedList: true, remoteCheckedAt: NOW - 3 * DAY } })
    expect(rows(saved).Список).toBe("сохранённый от прошлого запуска, проверен 3 дн назад")
    const fresh = report({ models: { remoteCheckedAt: NOW - 30_000 } })
    expect(rows(fresh).Список).toBe("свежий ответ API, проверен только что")
    expect(debugLines(fresh, NOW + HOUR).find((line) => line.label === "Список")?.text).toBe(
      "свежий ответ API, проверен 1 ч назад",
    )
  })

  test("says when the usage has not been fetched yet", () => {
    const lines = rows(report({ usage: null }))
    expect(lines[""]).toBe("ещё нет")
    expect(lines).not.toHaveProperty("Окна")
  })
})

describe("debugText: the window for copy c", () => {
  test("has a heading on its own line and a row as name and value", () => {
    expect(
      debugText(report({ options: { profile: "sandbox" }, models: { remoteCheckedAt: NOW - 5 * MINUTE } }), NOW),
    ).toBe(
      [
        "Загруженные настройки",
        "  profile: sandbox",
        "",
        "folder",
        "  b1gfolder00000000000 (из опций)",
        "",
        "Токен",
        "  Состояние: действует",
        `  Действует до: ${new Date(Date.UTC(2026, 11, 10, 15, 30)).toLocaleString()}`,
        "  Начало токена: t0ken-…(31)",
        "",
        "Модели",
        "  Всего: 13: из опций 2, из API 11",
        "  Список: свежий ответ API, проверен 5 мин назад",
        "",
        "Квота",
        "  План: enterprise",
        "  Окна: 5ч 29% · 7д 35%",
      ].join("\n"),
    )
  })
})

describe("agoText", () => {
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
});
