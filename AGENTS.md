# AGENTS.md - opencode-usage

## Project scope

The repository holds the OpenCode code of the Usage plugin: the server package `src/opencode-server.ts` registers the subscription quota RPC, and `plugins/usage-insights` is a native OpenCode Desktop plugin on Psychoscript with TSX (GUI contract `1.23`). OpenCode reads `.tsx` itself, the screen has no build step.

The repository is for OpenCode only: do not add entry points for other agents, a marketplace, or reading of other agents' sessions here.

## Checks

Before a commit, run:

```bash
npm run check
```

The aggregator runs lint, typecheck, the WASM build, the tests, and `version:check`. The tests must not build the project again. The screen types come from `@opencode/plugin` and are checked in `npm run typecheck`; `npm run check:opencode` separately checks the manifest and the screen types and needs no network. Psychoscript does not allow `enum`, `namespace`, `#private`, or constructor parameter properties.

## Versions and release

Use Semantic Versioning. Bug fixes and backward-compatible corrections require PATCH; backward-compatible features and additions require MINOR; breaking changes, incompatible migrations, a full redesign, and operator-designated large changes require MAJOR. Before every release, determine and record the bump rationale, update the authoritative version manifests, the lockfile, and the release metadata, and make sure that the tag, package, and release versions match. State the selected bump and its reason in the release notes. Documentation-only changes and internal test-only changes do not change the version unless repository policy says otherwise.

The package version, the lockfile, and `plugins/usage-insights/plugin.toml` are synchronized through `.version-bump.json`. Release CI builds `dist/` (including `usage.wasm`) and adds it to the release commit. The tag is only `vX.Y.Z`. Do not use the `opencode-dist` branch.

Rust is built with the pinned toolchain from `rust-toolchain.toml` for the target `wasm32-unknown-unknown`; `scripts/build-opencode-wasm.sh` must not look for Docker or another fallback toolchain.

The primary repository is Forgejo `e.remezov/opencode-usage`. On a push to `main`, the `release` job in `.forgejo/workflows/ci.yml` bumps the patch version, creates the tag, and creates the release. For MINOR and MAJOR, set the version in advance with `npm run version:bump -- X.Y.Z`. Mark a commit without a release with `[skip ci]`. GitHub `drode1/opencode-usage` is a mirror: `github-release.yml` publishes the release there by tag. Do not push to GitHub directly.

- The build script is named `bundle`. Do not add `build`, `prepare`, `prepack`, `install`, `preinstall` or `postinstall` to the `package.json` scripts: on an install from Git, npm then runs a nested `npm install`, and OpenCode does not run it and does not load the plugin.
