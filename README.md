# opencode-usage

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project or Anomaly.

A usage plugin for OpenCode: the **Usage** window in OpenCode Desktop and a server RPC with subscription quotas for Cursor, Grok Bot, Codex, Claude and OpenCode. Go and Console limits are read per connection without changing the active workspace. Release tags `vX.Y.Z` point to a commit with the built `dist/usage.wasm`. The server uses the packaged Rust sidecar when a binary for the current platform is present and falls back to the built-in TypeScript implementation otherwise.

**Grok Bot.** With the browser sign-in of the [Grok Bot plugin](https://github.com/drode1/opencode-grok-bot), its card shows the limits of the whole Grok Build (formerly Cursor) account, not of bots alone. Grok Bot reports no tokens or cost, so the card counts replies in OpenCode chats, including those copied from the Grok Bot app; Grok Bot chats do not appear on the Sessions tab. The desktop app login gives no limits, only reply counts.

**CpeopleTeam AI.** The card shows token and cost usage from OpenCode sessions. The service does not expose a user quota or reset timestamp through its Agent API, so the card marks those values as unavailable.

Usage without an account ID appears separately for providers with subscriptions. **Refresh** retries a failed load once loading stops. A completed scan with incomplete data keeps its known totals. A failed or unfinished request with no tokens and no cost does not mark the data as incomplete. A successful reply without usage, such as an imported one, does.

For up to five minutes, the window reuses up to four small scans (4096 aggregate rows total) and one larger session list (up to 25,000 rows). Changing the period replaces the large list. The window discards the snapshot when the server, directory, project, session, local day or UTC offset changes, or when it detects a different set of subscription accounts. No message bodies are cached. Reopening the panel shows the previous result at once, marked as earlier data, and refreshes it in the background.

The server plugin keeps the numbers it extracts from message records in its own `usage-cache.db` beside `opencode.db` (mode 0600), so later scans parse only new and changed records. It holds record and session IDs, connection IDs, model names, token counts and cost, but no message text. `opencode.db` is only read and remains the source of the totals, so deleted sessions still drop out of them. The file can be deleted at any time; a damaged one is removed and rebuilt.

For an optional estimate, place `usage-estimate.json` beside `opencode.db` with `providerID`, `first` and `second` (connection IDs), `percent` (1–99 for the first account), `from` (inclusive) and `to` (exclusive) in Unix milliseconds. Only unassigned usage in this window is split, and only when both subscriptions are visible. Cards include the allocated amounts without a percentage note. To revert, remove the file and reopen the panel after the cache expires. The database stays unchanged.

## Contents

- `plugins/usage-insights`: native OpenCode Desktop plugin, needs OpenCode Desktop 2.6.7 or newer (GUI contract 1.23).
- `src/opencode-server.ts`: OpenCode server package with the RPC `my-usage-subscriptions` and `@eremezov/opencode-usage.subscriptions` (methods `quotas` and `applyReset`).
- `rust/usage.rs`: WASM aggregation of usage by model and provider.
- `rust/usage-core`: Rust quota-normalization and provider-rollup core, packaged as a line-oriented stdio sidecar.

The server adapter keeps network access, provider response-shape extraction and RPC registration in TypeScript. Percentage and Cursor money normalization execute through the packaged Rust sidecar when available and use the equivalent TypeScript fallback otherwise. The existing WASM asset remains for compatibility with the current usage window contract.

## Install

Add the exact release tag to `plugins` in `opencode.json` and restart OpenCode. Use the SSH address of the Forgejo repository. The tag fixes the installed version:

```json
"plugins": [
  "git+ssh://git@github.com/drode1/opencode-usage.git#vX.Y.Z"
]
```

OpenCode installs the package from the repository without manual cloning. The package exports `plugins/usage-insights/plugin.toml` as `./gui-experimental`. Allow the plugin on first start and grant `server-write`: OpenCode needs it for RPC calls over POST. Spending a rate limit reset (Codex or Claude) still asks for its own confirmation. The info icon beside **Rate Limit Resets** lists the resets and their dates, and the one on the Grok Bot card explains what it does not report. Press an icon to keep its text open. Notes are plain, incomplete data is yellow and errors are red. Each limit shows the date its window ends and the time left until then.

## Rollback

Set the `opencode.json` plugin ref to an earlier release tag, for example `#v1.0.5`, and restart OpenCode. OpenCode loads that version from the same git+ssh repository. Keep the versioned ref in `opencode.json`; do not delete the plugin folder manually.

## Development

```sh
npm ci
npm run check        # lint, typecheck, WASM and sidecar builds, tests, Rust checks, version:check
npm run check:opencode   # OpenCode plugin manifest and types
```

The Rust build needs the toolchain pinned in `rust-toolchain.toml` with `wasm32-unknown-unknown`.

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![Providers: limits and usage for four connections](docs/screenshots/providers.png)
![Sessions: tokens, cache and cost for five sessions over the past seven days](docs/screenshots/sessions.png)
