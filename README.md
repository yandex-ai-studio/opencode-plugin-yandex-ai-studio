# opencode-plugin-yandex-ai-studio

[OpenCode](https://opencode.ai) plugin: провайдер **Yandex AI Studio** (OpenAI-compatible API) с автоматическим обновлением IAM-токена через `yc iam create-token` (без опции `profile` — без `--profile`).

**Что даёт:**
- провайдер с живым списком моделей (кураторский каталог `/models-codex`), thinking-effort варианты (`#high`, `#none`, …);
- IAM-токен сам обновляется (quiet и интерактивный браузерный вход — с тостами и OS-нотификациями);
- квоты подписки: футер `YC[5ч%/7д%]`, команда `/yc-usage`, умный 429-retry по времени сброса окна;
- self-heal по 401/403 (перезапуск `yc` и повтор);

Команды:
- `/yc-auth` — принудительный refresh токена; результат — тост (success/error).
- `/yc-usage` — сводка по квотам подписки в окне (как `/yc-debug`): план, % окна 5ч/7д, время до сброса каждого окна и момент, когда числа получены. Квота запрашивается заново при открытии окна. Окно от `≥80%` выделяет соответствующее окно цветом предупреждения, при исчерпанном лимите — оба окна цветом ошибки и строка «Limit reached!». Пока окно открыто, предупреждения о квоте всплывающими сообщениями не показываются. Если API не ответил, окно сообщает причину и остаётся открытым. `c` копирует содержимое как текст. В карусели команд (Ctrl+P) окно открывается по имени "Yandex AI Studio: usage".
- `/yc-debug` — окно с отладочными сведениями: настройки, которые плагин получил; выбранная подписка со всеми полями, которые дал `/subscriptions` (включая folder и его источник), её план и квоту; состояние токена; модели. `c` копирует содержимое окна как текст. В карусели команд (Ctrl+P) то же окно открывается по имени "Yandex AI Studio: debug". Токен показывается началом и длиной, целиком — никогда.

Как это устроено внутри (transport, self-heal, список моделей, UX-контракт) — в [ARCHITECTURE.md](./ARCHITECTURE.md); подводные камни платформы OpenCode — в [AGENTS.md](./AGENTS.md).

## Конфигурация

Проверенная рабочая настройка — **глобальный** конфиг `~/.config/opencode/opencode.json` (провайдер доступен во всех проектах). Проектный `.opencode/opencode.jsonc` работает так же, если нужен scoped.

### Шаг 1 — секция `plugins` (серверная часть + опции)

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-plugin-yandex-ai-studio",
      "options": {
        "profile": "your-yc-profile",
        "providerID": "yandex-ai-studio",
        "providerName": "Yandex AI Studio"
      }
    }
  ]
}
```

`package` — абсолютный путь к каталогу плагина (или имя после публикации в npm). Опции передаются в `setup()` как `ctx.options`.

### Шаг 2 — `enabled_providers` (если ключ уже есть в конфиге)

OpenCode скрывает провайдеров, не входящих в `enabled_providers`, когда тот задан. Провайдер зарегистрируется, но не появится в списках моделей. Добавьте его id:

```jsonc
{
  "enabled_providers": ["your-existing-provider", "yandex-ai-studio"]
}
```

### Шаг 3 — перезапуск и проверка

```sh
opencode service restart
opencode plugin list        # yandex-ai-studio  local  .../index.ts
opencode models             # yandex-ai-studio/... — модель из каталога /v1/models-codex
```

Проверить credentials можно командой `/yc-auth` в TUI (принудительный refresh, результат — тост).

### Что задать в опциях обязательно

- **`profile`** — опционален: если не указан, `yc iam create-token` вызывается **без** `--profile` и использует активный профиль yc (тот, что установлен через `yc config profile activate`). Если указываете — профиль должен иметь живую федеративную сессию.
- **`folderId`** — опционален. Цепочка резолва: явная опция → **подписки пользователя** (`GET {baseURL}/subscriptions` по IAM-токену — берётся folder первой активной подписки, как делает Codex; при нескольких подписках — предупреждение) → `yc config get folder-id`. WARN в логе будет только если не нашлось нигде. Указывайте явно, только если подписок несколько и нужна не первая, либо токен и folder из разных облаков.

Для headless-режимов (`opencode run`, сервер без TUI) TUI-часть просто не грузится — серверная часть самодостаточна.

> Подводные камни платформы OpenCode — в [AGENTS.md](./AGENTS.md), внутреннее устройство — в [ARCHITECTURE.md](./ARCHITECTURE.md).

## Опции

| Опция | По умолчанию | Описание |
|---|---|---|
| `profile` | не задан → `yc` без `--profile` (активный профиль yc) | профиль `yc` для `iam create-token` |
| `baseURL` | `https://apps.ai.api.cloud.yandex.net/v1` | база для всех endpoint'ов (apps-вход AI Studio); чат идёт в `{baseURL}/chat/completions` с folder в `OpenAI-Project` |
| `codexModelsEndpoint` | `{baseURL}/models-codex` | ручка кураторского каталога (`x-folder-id`; `null` — отключить) |
| `usageEndpoint` | `{baseURL}/api/codex/usage` | ручка квот подписки (`x-folder-id`; кэш 60 с) |
| `subscriptionsEndpoint` | `{baseURL}/subscriptions` | подписки пользователя (Bearer, без folder-хедера); авто-резолв folderId по первой подписке; `null` — отключить |
| `modelsCacheMs` | `600000` | срок жизни инвентаря моделей |
| `providerID` | `"yandex-ai-studio"` | id провайдера в OpenCode |
| `folderId` | опция → первая подписка → профиль yc | folder id для заголовка `OpenAI-Project`; явно нужен только при нескольких подписках |
| `models` | `[]` (только каталог) | модели поверх каталога (`string` или `{id, name, context}`) |
| `ycBin` | `"yc"` | путь к бинарнику `yc` |
| `quietTimeoutMs` | `10000` | таймаут quiet-режима |
| `interactiveTimeoutMs` | `300000` | таймаут браузерной авторизации (5 мин) |
| `refreshIntervalMs` | `1800000` | тик проверки TTL |

## Безопасность

- Полный токен никогда не попадает в логи (`redact()`: первые 6 символов).
- В RPC-событиях токена нет вообще — только состояние и `expiresAt`.
- Токен хранится в plugin-scoped storage OpenCode (`ctx.storage`), локально на машине.
- На экране подключений OpenCode (`/connect`) у плагина есть способ входа «Yandex Cloud CLI (yc)». В учётных данных OpenCode хранится только факт входа, без поля для секрета: токен получает и обновляет сам плагин, и лежит он только в хранилище плагина.
- Там же хранится список моделей (`model-inventory`, до 7 дней), чтобы модели не пропадали при перезагрузке плагина.

## Разработка

```sh
npm install
npx tsc --noEmit
```

## TODO / идеи

- GUI-часть для OpenCode Desktop.
