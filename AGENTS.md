# AGENTS.md — opencode-usage

## Область проекта

Репозиторий содержит OpenCode-код плагина Usage: серверный пакет `src/opencode-server.ts` регистрирует RPC квот подписок, `src/gui.tsx` собирает экспериментальное окно, `plugins/usage-insights` — нативный плагин Rune Desktop.

Не добавляйте в этот репозиторий OMP-точку входа, marketplace или чтение omp-сессий. OMP-расширение находится в соседнем репозитории `usage-extension`.

## Проверки

Перед фиксацией запускайте:

```bash
npm run check
```

Агрегатор запускает lint, typecheck, сборку WASM и Vite, тесты и `version:check`. Тесты не должны собирать проект повторно. Отдельная проверка манифеста и типов плагина Rune требует сети: `npm run check:rune`.

## Версии и выпуск

Версия пакета, lockfile и `plugins/usage-insights/plugin.toml` синхронизируются через `.version-bump.json`. Release CI собирает `dist/` (в том числе `usage.wasm`) и добавляет её в коммит выпуска. Тег — только `vX.Y.Z`. Ветку `opencode-dist` не используйте.

Rust собирается закреплённым toolchain из `rust-toolchain.toml` с целью `wasm32-unknown-unknown`; `scripts/build-opencode-wasm.sh` не должен искать Docker или другой запасной toolchain.

Файлы `.forgejo/workflows/ci.yml` и `.deploy/` соответствуют общему эталону Forgejo. Auto-release не требует ручной записи в CHANGELOG.
- Сборка называется `bundle`. Не добавляй в `package.json` скрипты `build`, `prepare`, `prepack`, `install`, `preinstall`, `postinstall`: при установке из Git npm тогда запускает вложенный `npm install`, а Rune его не выполняет и не загружает плагин.
