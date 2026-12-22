# opencode-usage

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

Плагин Usage для OpenCode: окно **My usage** в Rune Desktop и серверный RPC квот подписок Cursor, Codex, Claude и OpenCode. Лимиты Go и Console запрашиваются отдельно для каждого подключения без смены активного рабочего пространства. Теги выпуска `vX.Y.Z` указывают на коммит с собранным `dist/` (`usage.wasm`).

Расход без идентификатора аккаунта отображается отдельно у провайдеров с подписками. Кнопка «Обновить» позволяет повторить запрос после ошибки загрузки. Если загрузка завершилась с неполными данными, панель показывает известные суммы.

В течение пяти минут окно хранит до четырёх небольших выборок (суммарно до 4096 строк агрегатов) и один большой список сессий (до 25 000 строк). Смена периода заменяет большой список. Окно сбрасывает кэш при смене сервера, каталога, проекта, сессии, местных суток или смещения UTC, а также при обнаружении изменения состава аккаунтов подписок. Тексты сообщений в кэш не попадают.

Для оценки можно создать `usage-estimate.json` рядом с `opencode.db`. Поля: `providerID`, `first` и `second` (ID подключений), `percent` (1–99 для первого аккаунта), `from` включительно и `to` исключительно в миллисекундах Unix. Распределяется только расход без привязки за этот период, когда видны обе подписки. Карточки учитывают распределённые суммы без подписи с процентами. Чтобы отменить распределение, удалите файл и откройте панель после истечения срока кэша. База не меняется.

## Состав

- `plugins/usage-insights` — нативный плагин Rune Desktop.
- `src/opencode-server.ts` — серверный пакет OpenCode: RPC `my-usage-subscriptions` и `@eremezov/opencode-usage.subscriptions` с методами `quotas` и `applyReset`.
- `rust/usage.rs` — WASM-свёртка расхода по моделям и провайдерам.

## Установка

**Rune, My usage.** Пакет подключает `./gui-experimental` через `plugins/usage-insights/plugin.toml`. Если плагин уже загружен из Git, не ставьте вторую копию. Для ручной установки: Скачайте `usage-insights-rune-plugin-vX.Y.Z.zip` из [Releases](https://github.com/drode1/opencode-usage/releases) или возьмите `plugins/usage-insights` из тега и скопируйте папку целиком в `<data>/plugins/usage-insights`. В macOS `<data>` — `~/Library/Application Support/rune-opencode`. При первом запуске подтвердите включение плагина и разрешение `server-write`: Rune требует его для вызовов RPC через POST. Использование сброса лимитов (Codex или Claude) по-прежнему требует отдельного подтверждения. У каждого лимита видно, когда закончится текущее окно и сколько до этого осталось.

**Серверный пакет.** Закрепите точный тег в `opencode.json` и перезапустите OpenCode:

```json
"plugins": [
  "git+https://github.com/drode1/opencode-usage.git#vX.Y.Z"
]
```

## Разработка

```sh
npm ci
npm run check        # lint, typecheck, сборка WASM, тесты, version:check
npm run check:rune   # манифест и типы плагина Rune
```

Для Rust-сборки нужен toolchain из `rust-toolchain.toml` с `wasm32-unknown-unknown`.

## Лицензия

MIT, см. [LICENSE](LICENSE).

## Скриншоты

![Providers: лимиты и расход по четырём подключениям](docs/screenshots/providers.png)
![Sessions: токены, кеш и стоимость пяти сессий за последние семь дней](docs/screenshots/sessions.png)
