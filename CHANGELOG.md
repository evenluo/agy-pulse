# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.1] - 2026-12-08

### Fixed

- Added opt-in TTL caching and in-flight deduplication for Language Server and `ConversationService` RPCs in `metrics.mjs` (`listCacheTtlMs: 30000`, `convCacheTtlMs: 5000`, and `metaCacheTtlMs: 5000` in `server.mjs`, with immediate metadata cache invalidation when `transcript.jsonl` changes), preventing heavy `ListConversations` scans from running every 2 seconds or multiplying across open windows.
- Replaced the unconditional 2-second `setInterval` in `ui/index.html` with sequential `setTimeout` scheduling, an in-flight guard (`inFlight` / queued refresh), collapsed-pane detection via `ResizeObserver` (`clientWidth`/`clientHeight` + `document.hidden`), and adaptive polling (`3s` while active, `10s` while idle, paused while collapsed/hidden).

## [0.5.0] - 2026-12-07

### Added

- Added `parseAutoCompactOverride` and `AGY_CLI_AUTO_COMPACT_OVERRIDE` support in `metrics.mjs` (`rpc > override > fallback` compaction limit precedence and `compaction override` summary output).
- Integrated `product.v1.ConversationService` RPCs (`GetConversation` and `ListConversations`) in `metrics.mjs` to expose conversation `title` and `runState`, enrich and merge `recentConversations`, and aggregate child conversation `subagents` token/cost rollups without altering parent summary totals.
- Extracted `cfg.modelId` labels and `quotaInfo` from `GetUserStatus` in `metrics.mjs` (cached for 60s with `GetCommandModelConfigs` fallback) to expose top-level `quota`, plus optional `discoveryCacheTtlMs` caching of `discoverLocalTranscripts()` that always refreshes the active conversation's transcript stats.
- Added collapsible context token breakdown (`#tokenBreakdownSection`) inside the Context card with a color-coded segmented bar, group share pills, and top-8 children per group.
- Added dynamic auxiliary pane tab title updates via `window.sidecar.ui.setTabTitle` (`Context <pct>%`, prefixed with `⚠` above 85%), header model quota badge (`#quotaBadge`), live `RUN_STATE_RUNNING` pulse indicator, conversation titles in `#convSelect`, `Override` / `自定义` compaction limit badge for `AGY_CLI_AUTO_COMPACT_OVERRIDE`, and a subagents/swarm rollup subcard (`#subagentsSection`) with click-to-inspect navigation.
- Added `window.__ANTIGRAVITY_SIDECAR_CONFIG__` / `window.__ANTIGRAVITY_SIDECAR_SEARCH__` bootstrap reading, `window.sidecar.onWorkspaceChange`, and `window.sidecar.ui.setTabTitle` to `ui/preload.js`, plus `discoveryCacheTtlMs: 5000` in `server.mjs`.
- Added adaptive `terminal_width` layout compaction (`stripAnsi`), model-family `data.quota` (`Q:XX%`), `data.cost.subagent_usd` / host cost fallback, running `data.subagents` (`⚡N`), `settings.json` `orchestrator` effort resolution, `AGY_CLI_AUTO_COMPACT_OVERRIDE` context fallback, `hg`/`jj` VCS handling in `resolveGitBranch`, and plain-text `--title` terminal window title mode (`formatTerminalTitle`) in `statusline.mjs` (documented in `README.md`, `README_CN.md`, and `skills/context-monitor/SKILL.md`).

### Changed

- Aligned `plugin.json` with the Antigravity v1 plugin schema (`$schema`, `license`, `keywords`, string `repository`) and expanded `test/manifest.test.mjs` schema assertions.
- Updated `README.md` and `README_CN.md` to remove the retired GPT-OSS 120B limitation, note higher model-specific RPC compaction thresholds (e.g., 512k on Gemini 4 Neon) and CLI `v1.5.15+` `AGY_CLI_AUTO_COMPACT_OVERRIDE`, document Antigravity App `v2.38.0+` BYOK billing alignment, and list `agy plugin validate` under Development.

### Fixed

- Resolved `MODEL_PLACEHOLDER_*` identifiers (such as `MODEL_PLACEHOLDER_M667`) across RPC field selection, dual-route Orchestrator collapsing (`placeholderId <-> backendId / displayName`), transcript `fromModel` backfill, lazy Language Server `GetCommandModelConfigs` / `GetUserStatus` catalog lookup, panel display/tooltips (`Model M667` fallback), and `statusline.mjs`.
- Tracked auto-compaction limit sources (`rpc` vs. `fallback`), inherited host-reported RPC compaction limits across turns of the same model or family that omit `maxContextTokens`, and labeled the 256k fallback estimate (`Est.` / `估算` badge and reason tooltip in the panel, `~` and `est. compaction limit` in the CLI summary).

## [0.4.1] - 2026-11-20

### Added

- Pricing profile for Gemini 4 Neon (`$3` / `$0.15` cached / `$15` per 1M tokens, flat 1M window with no `>200k` tier) in `pricing.mjs` and the UI pricing selector (`Orchestrator (Neon)` / `gemini-pro-orchestrator-neon` / `gemini-4-neon`).
- Recognition of `Extra High` effort suffixes in `statusline.mjs` and `ui/index.html`.

### Fixed

- Collapsed opaque `MODEL_PLACEHOLDER_*` (such as `MODEL_PLACEHOLDER_M537`) and display-only `modelId`s onto the single concrete backend ID seen for the same display name, so in-flight or empty RPC turns and pre-reload transcript turns no longer split into duplicate per-model cards or inflate `modelCount`.
- Hid opaque `MODEL_PLACEHOLDER_*` raw ID badges in the panel's per-model breakdown when no concrete backend route ID has been recorded yet.

## [0.4.0] - 2026-11-16

Upgrading from 0.3.0: rerun `node install.mjs` and restart Antigravity (or open a new window) so it picks up the updated `sidecar.json`.

### Added

- Pricing profile for Gemini 4 Hydrogen (`$1.50` / `$0.075` cached / `$7.50` per 1M tokens) in `pricing.mjs` and the UI pricing selector.
- Dual-mode `server.mjs`: integrates with Antigravity's native `sidecar_sdk` (`SidecarApp`) when launched by the host while keeping the zero-dependency standalone `node:http` server for `npm start` and tests, enforcing loopback `Host` validation in both modes.
- Panel integration with `window.sidecar.conversationId` and `window.sidecar.fetch`, `etag`-based polling with `(mtimeMs, size)` transcript caching, host surface prioritization (`ANTIGRAVITY_EXECUTABLE_DATA_DIR`), and light/dark theme contrast adaptation (`data-theme`).
- Read-only CLI summary mode in `metrics.mjs` (`--transcript`, `--conversation`, `--json`), `worktree.branch` and `~/...` `transcript_path` support in `statusline.mjs`, and `author`/`homepage`/`repository` metadata in `plugin.json`.

### Changed

- Removed `--watch` from production `sidecar.json` args (added `npm run dev` for local watch mode) and added `agent_permissions.allows_user_interactions: false`.
- Updated `skills/context-monitor/SKILL.md` to use read-only CLI inspection, `sidecar://` pills, and `customization://<dir>` links instead of calling restricted `JetboxWriteState` or editing `config.json` from agent subprocesses.
- Excluded `docs/` screenshots from `--plugin` installs in `install.mjs` and skipped non-effort parenthetical model suffixes (such as `Orchestrator (Carbon)`) when splitting effort levels.
- Labeled session-pooled average speed in multi-model conversations (`modelCount > 1`) as `avg · N models` (`均值 · N 模型`, with per-model speeds on hover) in the panel and `Avg(Nm)` in `statusline.mjs`.

### Fixed

- Precedence in `resolvePricingProfileKey` and `metrics.mjs` so Gemini 4 models paired with internal worker route IDs (such as `Gemini 4 Hydrogen (Orchestrator)` with `gemini-flash-worker-agy`) no longer fall back to Gemini 2.5 Flash pricing.
- Average, peak, and last-measured speed filter transcript stalls per model against each model's upper-quartile rate instead of a session-wide median, skip 1-second timestamp rounding spikes when longer turns exist, and omit unmeasured or stalled turns from the trend line instead of plotting them at 0 tok/s.
- RPC turns that fall back to transcript timestamps now go through the same stall and short-turn filters as transcript turns, turns over three minutes (up to ten) keep their measured speed, and earlier transcript turns stay in the session when the Language Server only reports metadata for recent turns.
- Turn, per-model, and session cache hit rates include cache write tokens in total input, and session/per-model cache savings subtract cache write premiums from total savings so `cost + saved` matches uncached cost.
- Multiple model switches before a single message are applied in order, interrupted latest turns show as interrupted on the Last turn card instead of displaying the prior turn's output, and Gemini 4 Carbon is labeled alongside Argon on their shared pricing profile.

## [0.3.0] - 2026-10-16

Upgrading from 0.2.0: rerun `node install.mjs`. If the Antigravity CLI is installed, this also adds the status line.

### Added

- A status line for the Antigravity CLI (`statusline.mjs`) shows model and thinking effort, git branch, turns and compactions, context usage, prompt cache hit rate, session tokens and cost, and average speed, from the same data as the panel. When the CLI is installed, `install.mjs` sets it as `statusLine` in `~/.gemini/antigravity-cli/settings.json` (`--cli-settings` or `AGY_CLI_SETTINGS_PATH` change the path), keeps a `statusLine` you set up yourself, and `--uninstall` removes only its own.

### Changed

- The Speed card headlines the session's average speed instead of the last turn's, so short tool-call turns no longer make it jump around. The footer shows the speed of the last turn with a measured duration next to the peak.
- Without RPC, a turn slower than 8 tok/s counts as waiting for tool approval and gets no speed. The average speed also leaves out turns far below the session's median speed and, when longer ones exist, turns under 100 output tokens.
- The installer notifies the running Antigravity only when it writes the default `~/.gemini/config`. With `--config-dir` or `AGY_CONFIG_DIR` pointing elsewhere it only writes `config.json`, and the change takes effect after a restart.

### Fixed

- Running `npm test` inside Antigravity no longer changes the host's sidecar settings.
- Without RPC, the Last turn card shows the output tokens of the final reply instead of the turn before it.

## [0.2.0] - 2026-10-15

First release under the name agy-pulse. Upgrading from 0.1.0:

- Node.js 20 or later is required.
- The `ANTIGRAVITY_SIDECAR_UI_TOKEN` check is gone; nothing needs to be configured instead.
- The sidecar ID and `config.json` keys are unchanged, so rerunning `node install.mjs` updates an existing install in place.

### Security

- The server rejects requests whose `Host` header is not `127.0.0.1`, `localhost`, or `[::1]` (HTTP 403), so a web page cannot read `/api/metrics` through DNS rebinding.

### Fixed

- Gemini 4 Argon has its own price ($2 / $0.10 cached / $10 per 1M tokens, doubling for turns from 2026-12-01) instead of Gemini 3.1 Pro's, and no 200k tier.
- Claude Sonnet 4.6 and Opus 4.6–5 no longer get a >200k surcharge; Anthropic bills their full 1M window at the standard price.
- The 200k tick and legend show only when the current model's price has a long-context tier.
- Installer no longer overwrites `config.json` with an empty object when the file is not valid JSON; it now stops with an error and leaves the file unchanged.
- Installer writes `config.json` with an atomic rename instead of a copy, and writes through a symlinked `config.json` instead of replacing the link.
- Installer keeps only one registration of the sidecar enabled, including plugin directories with another name (for example one created by `agy plugin install`); `--status` and `--uninstall` cover them too.
- `install.mjs` and `server.mjs` detect being the entrypoint when started through a symlink.
- Installer resolves symlinks when it checks whether it runs inside `plugins/` (macOS `/var` -> `/private/var`, a symlinked `~/.gemini`).
- Installer rejects unknown options instead of silently doing a standalone install.
- Panel escapes model names and conversation IDs before inserting them into HTML.
- Selecting a conversation without a local transcript no longer shows the latest conversation's transcript under that ID.
- The multi-model pricing label follows the selected UI language.
- A metrics error returns HTTP 500 instead of crashing the sidecar.
- Transcript lines that are valid JSON but not objects (such as `null`) are skipped instead of failing every request.

### Changed

- Project renamed to **agy-pulse**; links point to `github.com/evenluo/agy-pulse`. The sidecar ID stays `context-monitor`, so existing installs keep working.
- Split the 1,650-line `server.mjs` into `server.mjs`, `metrics.mjs`, `pricing.mjs`, and `ui/`.
- Standalone install copies the whole sidecar directory.
- The panel pauses polling while it is hidden.
- Panel wording: shorter labels in plain words, no unexplained abbreviations, and every label in both languages. Cache savings show as a positive amount instead of a negative percentage.
- Panel layout: the distance to auto-compaction comes first and the model window second; the conversation title shows at any width; in a narrow pane the turns table keeps #, Context, tok/s, and Cost; TTFT and the thinking split are hidden when the data source does not provide them.
- The server reads `ui/` files on each request, so UI edits show up without a restart.
- Node.js 20 or later is required; CI tests Node.js 20, 22, and 24 on Linux, macOS, and Windows.

### Removed

- The `ANTIGRAVITY_SIDECAR_UI_TOKEN` check. It accepted every `GET` request, and every route is `GET`.

### Added

- Price profiles for the models Antigravity offers that were billed at another model's price: Claude Opus 5.5, Claude Sonnet 5.5, Gemini 3.6–3.8 Flash (price doubles from 2027-01-01), and Gemini 3 Flash. Model names map by family and version.
- README sections on data sources, metric definitions, privacy, limitations, and troubleshooting; screenshots.
- `CONTRIBUTING.md`, `AGENTS.md`, `SECURITY.md`, and a demo fixture for local development.

## [0.1.0] - 2026-10-14

- Initial release. Its commit message calls it v1.0.0; it was renumbered before any tag was published.

[Unreleased]: https://github.com/evenluo/agy-pulse/compare/v0.5.1...HEAD
[0.5.1]: https://github.com/evenluo/agy-pulse/compare/v0.5.0...v0.5.1
[0.5.0]: https://github.com/evenluo/agy-pulse/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/evenluo/agy-pulse/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/evenluo/agy-pulse/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/evenluo/agy-pulse/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/evenluo/agy-pulse/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/evenluo/agy-pulse/releases/tag/v0.1.0
