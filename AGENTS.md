# AGENTS.md — opencode-usage

## Область проекта

Репозиторий содержит OpenCode-код плагина Usage: серверный пакет `src/opencode-server.ts` регистрирует RPC квот подписок, `plugins/usage-insights` — нативный плагин OpenCode Desktop на Psychoscript с TSX (контракт GUI `1.23`). OpenCode читает `.tsx` сам, шага сборки у экрана нет.

Репозиторий только для OpenCode: точки входа других агентов, marketplace и чтение чужих сессий сюда не добавляйте.

## Проверки

Перед фиксацией запускайте:

```bash
npm run check
```

Агрегатор запускает lint, typecheck, сборку WASM, тесты и `version:check`. Тесты не должны собирать проект повторно. Типы экрана берутся из `@opencode/plugin` и проверяются в `npm run typecheck`; `npm run check:opencode` отдельно проверяет манифест и типы экрана, сеть ему не нужна. В Psychoscript нельзя `enum`, `namespace`, `#private` и поля в параметрах конструктора.

## Версии и выпуск

Используйте Semantic Versioning. Исправления ошибок и обратно совместимые исправления требуют PATCH; обратно совместимые возможности и добавления требуют MINOR; ломающие изменения, несовместимые миграции, полный редизайн и крупные изменения по решению оператора требуют MAJOR. Перед каждым выпуском определите и зафиксируйте причину выбранного повышения, обновите авторитетные манифесты версии, lockfile и метаданные выпуска и убедитесь, что версии тега, пакета и релиза совпадают. Укажите выбранное повышение и его причину в примечаниях к релизу. Изменения только в документации и внутренних тестах не меняют версию, если политика репозитория не требует иного.

Версия пакета, lockfile и `plugins/usage-insights/plugin.toml` синхронизируются через `.version-bump.json`. Release CI собирает `dist/` (в том числе `usage.wasm`) и добавляет её в коммит выпуска. Тег — только `vX.Y.Z`. Ветку `opencode-dist` не используйте.

Rust собирается закреплённым toolchain из `rust-toolchain.toml` с целью `wasm32-unknown-unknown`; `scripts/build-opencode-wasm.sh` не должен искать Docker или другой запасной toolchain.

Основной репозиторий — Forgejo `e.remezov/opencode-usage`. Job `release` в `.forgejo/workflows/ci.yml` на push в `main` поднимает patch-версию, ставит тег и создаёт релиз. Для MINOR и MAJOR заранее задайте версию через `npm run version:bump -- X.Y.Z`. Коммит без выпуска помечайте `[skip ci]`. GitHub `drode1/opencode-usage` — зеркало: релиз там публикует `github-release.yml` по тегу. Напрямую в GitHub не отправляйте.
- Сборка называется `bundle`. Не добавляй в `package.json` скрипты `build`, `prepare`, `prepack`, `install`, `preinstall`, `postinstall`: при установке из Git npm тогда запускает вложенный `npm install`, а OpenCode его не выполняет и не загружает плагин.
