# Фикстуры API Yandex Cloud

Ответы API Yandex Cloud (`https://api.cloud.yandex.net`). Их используют
unit-тесты и поддельный сервер в `test/integration/opencode-run/`, когда
плагин спрашивает имена каталога и облака для окна `/yc-debug`.

| Файл | Запрос | Как получен |
|---|---|---|
| `endpoints.json` | `GET /endpoints` | записан с настоящего сервера |
| `folder.json` | `GET /resource-manager/v1/folders/{folderId}` | написан по справочнику API |
| `cloud.json` | `GET /resource-manager/v1/clouds/{cloudId}` | написан по справочнику API |

## `endpoints.json`

Публичный документ обнаружения: идентификатор каждого сервиса и его адрес
(`host:port`, без схемы — подразумевается HTTPS). Токена не требует и
персональных данных не содержит, поэтому записан целиком, как ответил сервер:
113 сервисов, 23 декабря 2026 г.

```sh
curl -sS https://api.cloud.yandex.net/endpoints -o endpoints.json
```

## `folder.json` и `cloud.json`

Настоящий ответ требует IAM-токена и содержит имена настоящего каталога и
облака, поэтому эти два файла не записаны, а написаны по справочнику Resource
Manager (`cloud.yandex.ru/docs/resource-manager/api-ref`). Имена полей — те,
что в справочнике: `cloudId`, `organizationId`. Форма настоящих ответов об
имеющихся каталоге и облаке живьём не видана. Если она окажется другой, плагин
не сломается: ответ без нужных полей не используется, и причина записывается
в журнал.

Что видано живьём 23 декабря 2026 г. — запрос без токена. Адрес
`resource-manager.api.cloud.yandex.net:443` (так документ обнаружения пишет
адрес сервиса) отвечает `401` с телом
`{"code":16,"message":"Authorization header is missing",...}`; поддельный
сервер отвечает так же.

Идентификаторы — те же заглушки, что в фикстурах AI Studio
(`../aistudio/generated/`): каталог `b1gfixtures000000000`, облако
`yc.fixtures.cloud`, организация `yc.organization-manager.fixtures`.
