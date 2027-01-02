# Usage for OpenCode

<p align="center">
  <a href="README.md">English</a> |
  <a href="README_RU.md">Русский</a>
</p>

> **Disclaimer.** This is an independent plugin. It is not affiliated with, endorsed by or maintained by the OpenCode project, Anomaly, Cursor, xAI, OpenAI or Anthropic.

A usage plugin for OpenCode: the **Usage** window in OpenCode Desktop and a server RPC with subscription quotas for Cursor, Grok Bot, Codex, Claude and OpenCode. Go and Console limits are read per connection without changing the active workspace. Release tags `vX.Y.Z` point to a commit with the built `dist/usage.wasm`. They hold no Rust sidecar yet, so an installed version counts limits in TypeScript; the sidecar runs only where you build it.

## Requirements

- **Usage window:** OpenCode Desktop 2.6.7 or newer (GUI contract 1.23).
- **Quotas on the server:** OpenCode 2.x. Nothing else to install.
- **Development:** Node.js 26, npm and the Rust toolchain from `rust-toolchain.toml` with `wasm32-unknown-unknown`.

## How it counts

**Grok Bot.** With the browser sign-in of the [Grok Bot plugin](https://github.com/drode1/opencode-grok-bot), its card shows the limits of the whole Grok Build (formerly Cursor) account, not of bots alone. Grok Bot reports no tokens or cost, so the card counts replies in OpenCode chats, including those copied from the Grok Bot app; Grok Bot chats do not appear on the Sessions tab. The desktop app login gives no limits, only reply counts.

**CpeopleTeam AI.** The card shows token and cost usage from OpenCode sessions. The service does not expose a user quota or reset timestamp through its Agent API, so the card marks those values as unavailable.

Usage without an account ID appears separately for providers with subscriptions. **Refresh** retries a failed load once loading stops. A completed scan with incomplete data keeps its known totals. A failed or unfinished request with no tokens and no cost does not mark the data as incomplete. A successful reply without usage, such as an imported one, does.

**Opening the window.** It draws what it showed last and reads everything again behind it. A line on top says when the shown numbers were read until the new ones arrive. The last view is kept in the app's own storage (`last-view`), so it is there after a restart too: account labels, limits, daily totals and list prices, no message text and no chat titles. It is a throwaway copy with a format version; another version is ignored. After midnight the saved totals are not shown, because "today" would mean yesterday.

Each account appears as soon as its provider answers, so a slow or hanging one holds back only its own card. The server asks the limit providers at most once a minute per account for all windows and folders. While a provider does not answer (network error, 5xx or 429), its account keeps the last limits for up to 15 minutes. Today's totals are read on every opening. Finished days are read again after ten minutes, so usage of a deleted or imported chat can lag that long; account cards count the history anew each time.

The window keeps up to four small scans (4096 aggregate rows total) and one larger session list (up to 25,000 rows). Changing the period replaces the large list. Accounts are counted over all projects, so every chat and folder of a server shares their scan.

The server plugin keeps the numbers it extracts from message records in its own `usage-cache.db` beside `opencode.db` (mode 0600), so later scans parse only new and changed records. It holds record and session IDs, connection IDs, model names, token counts and cost, but no message text. `opencode.db` is only read and remains the source of the totals, so deleted sessions still drop out of them. The file can be deleted at any time; a damaged one is removed and rebuilt.

For an optional estimate, place `usage-estimate.json` beside `opencode.db` with `providerID`, `first` and `second` (connection IDs), `percent` (1–99 for the first account), `from` (inclusive) and `to` (exclusive) in Unix milliseconds. Only unassigned usage in this window is split, and only when both subscriptions are visible. Cards include the allocated amounts without a percentage note. To revert, remove the file and reopen the panel after the cache expires. The database stays unchanged.

## Contents

- `plugins/usage-insights`: the Usage window, a native OpenCode Desktop plugin.
- `src/opencode-server.ts`: OpenCode server package with the RPC `my-usage-subscriptions` and `@eremezov/opencode-usage.subscriptions` (methods `quotas`, `applyReset` and `prices`), and `my-usage-history` (method `page`).
- `rust/usage.rs`: WASM aggregation of usage by model and provider. The release still builds it, but neither the window nor the server loads it.
- `rust/usage-core`: Rust quota-normalization core, built as a line-oriented stdio sidecar.

The server adapter keeps network access, provider response-shape extraction and RPC registration in TypeScript. Percentage and Cursor money normalization run in the Rust sidecar when a binary for the platform is present. Without one, or after its first failure, the same rules run in TypeScript.

## Install

Add the exact release tag to `plugins` in `opencode.json` and restart OpenCode. Use the SSH address of the repository. The tag fixes the installed version:

```json
"plugins": [
  "git+ssh://git@github.com/drode1/opencode-usage.git#vX.Y.Z"
]
```

OpenCode installs the package from the repository without manual cloning. The package exports `plugins/usage-insights/plugin.toml` as `./gui-experimental`. Allow the plugin on first start and grant `server-write`: OpenCode needs it for RPC calls over POST.

## The window

- **Providers:** a card for each connection with its limits, cost, tokens and a two-week trend. Each limit shows the date its window ends and the time left until then.
- **Models:** a table with the input, output, cache, total and approximate cost of each model, largest first, and all models together on top. A list chooses the period: today, yesterday, the last 7 days or the last 30 days, both with today. Days start at local midnight, and an answer belongs to the day it started. The total is input, output with reasoning, cache reads and cache writes; a narrow panel shows both kinds of cache as one number. A model used through several providers is one row; models without tokens are not listed. Numbers are shortened to K, M or B. The cost is these tokens at public API prices, so a subscription is not billed this way. A model with no public price shows a dash; the cost of all models then starts with ≥ and the icon turns yellow.
- **Sessions:** tokens, cache and cost of each session for the chosen period.
- **Activity:** the days of the past year when models worked.
- **Icons with a tooltip:** an explanation is a plain info icon, incomplete data is a yellow triangle, an error is a red cross. Hover over an icon to read its text. The icon beside **Rate Limit Resets** lists the resets and their dates, and the one on the Grok Bot card says what Grok Bot does not report.
- **Use reset:** spending a rate limit reset (Codex or Claude) asks for its own confirmation.

## Rollback

Set the `opencode.json` plugin ref to an earlier release tag, for example `#v1.0.7`, and restart OpenCode. OpenCode loads that version from the same git+ssh repository. Keep the versioned ref in `opencode.json`; do not delete the plugin folder manually.

## Development

```sh
npm ci
npm run check        # lint, typecheck, WASM and sidecar builds, tests, Rust checks, version:check
npm run check:opencode   # OpenCode plugin manifest and types
```

## License

MIT, see [LICENSE](LICENSE).

## Screenshots

![Providers: limits and usage for five connections](docs/screenshots/providers.png)

![Tooltips: the red one is open over an error, the info and warning icons are beside the other cards](docs/screenshots/notes.png)

![Sessions: tokens, cache and cost for five sessions over the past seven days](docs/screenshots/sessions.png)

![Activity: a calendar of the past year](docs/screenshots/activity.png)
