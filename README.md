# opencode-usage

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.

A usage plugin for OpenCode: the **My usage** window in Rune Desktop and a server RPC with subscription quotas for Cursor, Codex, Claude and OpenCode. Go and Console limits are read per connection without changing the active workspace. Release tags `vX.Y.Z` point to a commit with the built `dist/` (`usage.wasm`).

Subscription usage without an account ID appears separately under its provider. Within a session the panel caches up to four completed scans (4096 aggregate rows total) for five minutes. Use **Refresh** to fetch fresh data. The cache never stores message bodies.

For an optional estimate, place `usage-estimate.json` beside `opencode.db` with `providerID`, `first` and `second` (connection IDs), `percent` (1–99 for the first account), `from` (inclusive) and `to` (exclusive) in Unix milliseconds. Only unassigned usage in this window is split, and only when both subscriptions are visible. Estimates are labeled. Remove the file and refresh to revert; the database stays unchanged.

## Contents

- `plugins/usage-insights`: native Rune Desktop plugin.
- `src/opencode-server.ts`: OpenCode server package with the RPC `my-usage-subscriptions` and `@eremezov/opencode-usage.subscriptions` (methods `quotas` and `applyReset`).
- `rust/usage.rs`: WASM aggregation of usage by model and provider.

## Install

**Rune, My usage.** The package exports `plugins/usage-insights/plugin.toml` as `./gui-experimental`. Skip manual installation if the Git package is active. Manual installation: Download `usage-insights-rune-plugin-vX.Y.Z.zip` from [Releases](https://github.com/drode1/opencode-usage/releases) or take `plugins/usage-insights` from the tag, and copy the whole folder to `<data>/plugins/usage-insights`. On macOS `<data>` is `~/Library/Application Support/rune-opencode`. Allow the plugin on first start and grant `server-write`: Rune needs it for RPC calls over POST. A Codex credit reset still asks for its own confirmation.

**Server package.** Pin an exact tag in `opencode.json`, then restart OpenCode:

```json
"plugins": [
  "git+https://github.com/drode1/opencode-usage.git#vX.Y.Z"
]
```

## Development

```sh
npm ci
npm run check        # lint, typecheck, WASM build, tests, version:check
npm run check:rune   # Rune plugin manifest and types
```

The Rust build needs the toolchain pinned in `rust-toolchain.toml` with `wasm32-unknown-unknown`.

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![Providers: limits and usage for four connections](docs/screenshots/providers.png)
![Sessions: tokens, cache and cost for five sessions over the past seven days](docs/screenshots/sessions.png)
