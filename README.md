# opencode-usage

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.
>
> **Дисклеймер.** Это независимый плагин. Он не связан с проектом OpenCode и компанией Anomaly, не одобрен и не поддерживается ими.

[English](#english) · [Русский](#русский)

## English

A usage plugin for OpenCode: the **My usage** window in Rune Desktop and a server RPC with subscription quotas for Cursor, Codex and Claude. Release tags `vX.Y.Z` point to a commit with the built `dist/` (`usage.wasm`, GUI bundle).

### Contents

- `plugins/usage-insights`: native Rune Desktop plugin.
- `src/opencode-server.ts`: OpenCode server package with the RPC `my-usage-subscriptions` and `@eremezov/opencode-usage.subscriptions` (methods `quotas` and `applyReset`).
- `src/gui.tsx`: experimental window, built by Vite into `dist/gui-experimental.cjs`.
- `rust/usage.rs`: WASM aggregation of usage by model and provider.

### Install

**Rune, My usage.** Download `usage-insights-rune-plugin-vX.Y.Z.zip` from [Releases](https://github.com/drode1/opencode-usage/releases) or take `plugins/usage-insights` from the tag, and copy the whole folder to `<data>/plugins/usage-insights`. On macOS `<data>` is `~/Library/Application Support/rune-opencode`. Allow the plugin on first start and grant `server-write`: Rune needs it for RPC calls over POST. A Codex credit reset still asks for its own confirmation.

**Server package.** Pin an exact tag in `opencode.json`, then restart OpenCode:

```json
"plugins": [
  "git+https://github.com/drode1/opencode-usage.git#vX.Y.Z"
]
```

### Development

```sh
npm ci
npm run check        # lint, typecheck, WASM + Vite build, tests, version:check
npm run check:rune   # Rune plugin manifest and types
```

The Rust build needs the toolchain pinned in `rust-toolchain.toml` with `wasm32-unknown-unknown`.

### License

MIT, see [LICENSE](LICENSE).

## Русский

Плагин Usage для OpenCode: окно **My usage** в Rune Desktop и серверный RPC квот подписок Cursor, Codex и Claude. Теги выпуска `vX.Y.Z` указывают на коммит с собранным `dist/` (`usage.wasm`, GUI-бандл).

### Состав

- `plugins/usage-insights` — нативный плагин Rune Desktop.
- `src/opencode-server.ts` — серверный пакет OpenCode: RPC `my-usage-subscriptions` и `@eremezov/opencode-usage.subscriptions` с методами `quotas` и `applyReset`.
- `src/gui.tsx` — экспериментальное окно, собирается Vite в `dist/gui-experimental.cjs`.
- `rust/usage.rs` — WASM-свёртка расхода по моделям и провайдерам.

### Установка

**Rune, My usage.** Скачайте `usage-insights-rune-plugin-vX.Y.Z.zip` из [Releases](https://github.com/drode1/opencode-usage/releases) или возьмите `plugins/usage-insights` из тега и скопируйте папку целиком в `<data>/plugins/usage-insights`. В macOS `<data>` — `~/Library/Application Support/rune-opencode`. При первом запуске подтвердите включение плагина и разрешение `server-write`: Rune требует его для вызовов RPC через POST. Сброс кредита Codex по-прежнему требует отдельного подтверждения.

**Серверный пакет.** Закрепите точный тег в `opencode.json` и перезапустите OpenCode:

```json
"plugins": [
  "git+https://github.com/drode1/opencode-usage.git#vX.Y.Z"
]
```

### Разработка

```sh
npm ci
npm run check        # lint, typecheck, сборка WASM + Vite, тесты, version:check
npm run check:rune   # манифест и типы плагина Rune
```

Для Rust-сборки нужен toolchain из `rust-toolchain.toml` с `wasm32-unknown-unknown`.

### Лицензия

MIT, см. [LICENSE](LICENSE).

## Screenshots / Скриншоты

![Providers: лимиты и расход по четырём подключениям](docs/screenshots/providers.png)
![Sessions: токены, кеш и стоимость пяти сессий за последние семь дней](docs/screenshots/sessions.png)
