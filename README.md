# opencode-usage

Плагин Usage для OpenCode: окно **My usage** в Rune Desktop и серверный RPC квот подписок Cursor, Codex и Claude.

**Версия:** `0.14.3`. Теги выпуска — только `vX.Y.Z`; тег указывает на коммит в `main` с собранным `dist/` (`usage.wasm`, GUI-бандл).

## Состав

- `plugins/usage-insights` — нативный плагин Rune Desktop (`plugin.toml`, `init.js`, `view.js`, `activity.js`, локали, иконки).
- `src/opencode-server.ts` — серверный пакет OpenCode: RPC `my-usage-subscriptions` и `@eremezov/opencode-usage.subscriptions` с методами `quotas` и `applyReset`.
- `src/gui.tsx` — экспериментальное окно, собирается Vite в `dist/gui-experimental.cjs`.
- `rust/usage.rs` — WASM-свёртка расхода по моделям и провайдерам.

## Установка

### Rune: My usage

Скопируйте папку `plugins/usage-insights` из тега выпуска целиком в `<data>/plugins/usage-insights`. В macOS каталог `<data>` — `~/Library/Application Support/rune-opencode`. При первом запуске подтвердите включение плагина и проверьте запись `usage-insights` в **Settings › Extensions › Plugins**.

Подтвердите разрешение `server-write` для My usage. Rune требует его для вызовов RPC через POST, включая чтение квот и цен. Сброс кредита Codex по-прежнему требует отдельного подтверждения в панели.

### Серверный пакет

Подключите пакет по точному тегу выпуска в `~/Library/Application Support/rune-opencode/opencode.json`:

```json
"plugins": [
  "git+https://github.com/drode1/opencode-usage.git#v0.14.3"
]
```

Перед сменой пина сверьте SHA тега источника. Перезапустите OpenCode. Окно запрашивает квоты через RPC `my-usage-subscriptions` выбранного сервера; сброс кредита Codex требует выбора кредита и подтверждения.

## Разработка

```bash
npm ci
npm run check        # lint, typecheck, WASM + Vite build, тесты, version:check
npm run check:rune   # манифест и типы плагина Rune по закреплённой ревизии контракта
```

Rust-сборка требует закреплённый toolchain из `rust-toolchain.toml` (`wasm32-unknown-unknown`).

Часть окна читает данные через `Server.Resource` выбранного сервера: Go/Console-квоты, сессии, статистику активности. Квоты Cursor, Codex и Claude приходят из серверного пакета этого репозитория. Если провайдер не сообщает цену модели, окно берёт прайс из каталога [models.dev](https://models.dev) через тот же RPC, как OMP.
