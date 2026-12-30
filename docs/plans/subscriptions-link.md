# Ссылка на управление подписками в окне `/yc-usage`

Задача: из окна `/yc-usage` дать пользователю путь на страницу управления подписками — https://aistudio.yandex.ru/manage/link/subscriptions. Ветка `subscriptions-link`, от `master` `73a1733` (30 декабря 2026).

## Решение: действие окна, а не ссылка

- Строка `Subscriptions   manage in the browser (m)`; клавиша **`m`** (manage) или щелчок мышью по строке открывают страницу в браузере. Окно остаётся открытым. Тост — только о неудаче (страница не открылась, запрос не дошёл до серверной части): открывшийся браузер — сам отчёт, а тост на экране один, и новый вытеснил бы показанный.
- Почему не текст ссылки: OpenCode сам захватывает мышь (`tui.mouse`), поэтому терминал клик по ссылке не видит, а OpenTUI гиперссылок (OSC 8) не поддерживает. Получился бы текст, который нужно набирать руками.
- Клавиша `m` — выбор пользователя из `b` (browser) / `s` (subscriptions) / `m` (manage): клавиша называет действие, в окне свободна.
- **Русская раскладка.** Терминал сообщает букву раскладки, а не клавишу; базовую раскладку сообщает только kitty keyboard protocol (kitty, WezTerm, Ghostty), а VTE — нет. Поэтому рамка окон привязывает каждую буквенную клавишу и её двойника (`CYRILLIC_TWINS`: `c` → `с`, `m` → `ь`) — во всех окнах плагина сразу.
- Браузер открывает серверная часть той же функцией, что и OAuth вход, — `openInBrowser()` (`src/token-oauth.ts`: переменная `BROWSER`, иначе программа рабочего стола). Интерфейсная часть только просит её методом контракта `openSubscriptions` (интерфейсная часть зовёт серверную через `serverOf(context)`).
- Адрес — не константа, а функция аккаунта (`subscriptionsUrl` в `src/rpc.ts`): `https://aistudio.yandex.ru/manage/folders/<folder>/subscriptions/<id>`, где folder и id — папка и подписка из записи входа (`TokenAccount`). Без подписки в записи (папку называет опция `folderId`, или аккаунта ещё нет) открывается общий список подписок — константа `SUBSCRIPTIONS_URL`; её же `c` дописывает к тексту окна строкой `Subscriptions page: <адрес>`, только когда квота получена: адрес в окне есть лишь для копии.

## Как устроено

| Где | Что |
| --- | --- |
| `src/rpc.ts` | `SUBSCRIPTIONS_URL` (общий список) и `subscriptionsUrl(account)` (страница подписки аккаунта); метод `openSubscriptions` (без входа, ответ — отчёт о неудаче или `null`, когда браузер открывается: `REPORT_OR_NOTHING`) |
| `src/index.ts` | обработчик: ждёт `setupOver`, складывает адрес из `manager.account()`, зовёт `openInBrowser`; неудача — отчёт `error` с адресом страницы, успех — `null`; журнал `info` `the page of the subscriptions is asked for`, `warn` `the page of the subscriptions could not be opened` — обе с адресом |
| `src/tui/text.ts` | поле `action` у `WindowLine` (ключ действия строки); строка `Subscriptions` с `action: "m"`; `MANAGE_KEY`; `usageText` дописывает адрес |
| `src/tui/window.tsx` | `WindowAction` (`bind`, `title`, `run`), проп `actions`: регистрация в слое клавиш окна, подписи в футере рядом с `copy c`, клик по строке с `action` (`clickOf` → `onMouseUp`) |
| `src/tui/usage.tsx` | проп `manage`; действие `m` → запрос серверной части; отчёт о неудаче — тост, а ответ `null` (браузер открывается) — без тоста |
| `src/tui/index.tsx` | `openUsage` передаёт `manage = server.call<Report \| null>("openSubscriptions", …)` |
| `test/helpers/fake-browser.mjs` | адрес не локального сервера только открывается (выход 0): подделка не ходит в Интернет |

Механизм `WindowAction` общий для рамки `Window`, поэтому следующее действие окна (в `/yc-debug` или `/yc-usage`) — это строка с `action` и элемент `actions`; правило — в `AGENTS.md` (правило про окно `/yc-debug`).

## Проверка

- Тест в настоящем интерфейсе (`usage-manage.test.ts`): на псевдотерминале без kitty keyboard protocol — как терминал на VTE — `ь` открывает страницу подписки, `с` копирует окно.
- `test/unit/tui-text.test.ts`: строка `Subscriptions` и её `action`, текст копии с адресом (без квоты адреса нет).
- `test/unit/rpc-contract.test.ts`: метод в списке; ответ — отчёт или `null`.
- `test/unit/index.test.ts` (`the openSubscriptions method`): поддельный браузер получил ровно адрес страницы, ответ — `null`; без браузера — отчёт `error` с адресом.
- `test/unit/tui.test.ts` (`the window of /yc-usage`): `m` и клик по строке спрашивают `openSubscriptions`, об успехе тоста нет; отчёт серверной части о неудаче — тост; клик по другой строке ничего не спрашивает; отказ метода — тост `error`. У поддельного контекста появился `dialogClick(text)`.
- `test/integration/tui/usage-manage.test.ts`: в настоящем интерфейсе `m` и щелчок по строке открывают страницу (поддельный браузер песочницы получил адрес), тоста об этом нет, окно остаётся открытым.
- `npm run check` — зелёный.

Документация: README (строка `/yc-usage` в таблице команд), `ARCHITECTURE.md` (абзац про окна и таблица журнала), `AGENTS.md` (правило про рамку окон), `test/integration/tui/README.md`.
