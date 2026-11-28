# Changelog

All notable changes to **Antigravity Context Relay** are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.2.0] - 2026-11-27

### Added
- Backend telemetry & quota decoding in `lib/context-report.mjs`: added `parseProtoDurationMs`, `parseUsageFromGenMetadata`, `estimateApiCostUsd`, and `collectTelemetryFromGenRows` to extract per-turn and session-wide prompt cache hit rates, cache creation/read/uncached input breakdown, TTFT, streaming TPS, 12-turn cache trend, 5-minute cache warmth TTL tracking, public API-equivalent cost/savings estimates, and `quotaInfo` from `model-catalog.json`, plus a compact `Telemetry:` summary line in CLI/text exports.
- Live Telemetry & Quota 2×2 card in the Context Monitor side panel (`sidecars/handoff/ui/monitor.js`, `styles.css`, and bilingual `sidecars/handoff/locales/{en,zh}.json`) featuring session-wide cumulative prompt cache hit rate (`Σ cache_read / Σ (uncached + cache_write + cache_read) × 100%`) as headline and totals alongside a 12-turn sparkline, an `i` formula popover, latest + session-average TPS/TTFT, an explicitly estimated 5-minute cache warmth countdown badge, model quota remaining bar with reset countdown, and estimated API cost/savings pill.
- Settings tab 3 one-click scenario presets (`Observer Only`, `Seamless Relay`, and `Structured + Auto-Archive`) in `sidecars/handoff/ui/settings.js` and bilingual UI locale bundles.
- Sidecar quota sync in `sidecars/handoff/main.mjs`: reduced `CATALOG_TTL_MS` to 60s and persisted `quotaInfo` (`remainingFraction`, `resetTime`) from `GetAvailableModels` into `model-catalog.json`.
- Phase 2 warm handoff lineage metrics across `scripts/handoff.mjs`, `lib/chains.mjs`, and `sidecars/handoff/ui/history.js`: records `seedTokens`, `modelInherited`, and `cacheWarmAtHandoff` per continuation generation, emits `cacheWarning` on model fallback, and displays `~seed`, `Warm relay`, and `Model fallback · cold` badges in Chain History.
- Diagnostic CLI tool `scripts/doctor.mjs` (plus `--strict` offline manifest validator aligned with `agy plugin validate --strict`) with automatic path/secret redaction.
- GitHub Issue templates (`.github/ISSUE_TEMPLATE/config.yml`, `bug_report.yml`, `feature_request.yml`), full 4-tab static side panel screenshots (`assets/screenshot-monitor.png`, `assets/screenshot-history.png`, `assets/screenshot-settings.png`, `assets/screenshot-templates.png`), social preview banner (`assets/social-preview.png`), and refreshed bilingual README landing pages with Release archive install steps, Privacy & Safety, and FAQ sections.

### Changed
- Changed default `handoffOnCompacted` to `false` in `config.json` for new installs to prevent abrupt hijacking on older pre-compacted conversations (still available in Settings and via the `Structured + Auto-Archive` preset).

## [2.1.0] - 2026-11-27

### Added
- Rebranded plugin to **Antigravity Context Relay** (`context-relay`) with non-destructive automatic migration from legacy `~/.gemini/auto-handoff/` to `~/.gemini/context-relay/`, legacy plugin folder cleanup on global install, and full dual env var compatibility (`CONTEXT_RELAY_*` with `AUTO_HANDOFF_*` fallback).
- Decoupled user configuration, runtime state, handoff chains, episode digests, custom prompt templates, FTS5 history index, and model catalog under `~/.gemini/context-relay/` so plugin updates never overwrite user data.
- Cross-process advisory file locking (`lib/file-lock.mjs`) and atomic temp-file writes (`writeJsonAtomic`, `writeTextAtomic`, `updateJsonLocked`) across config, state, chains, and registry updates.
- Multi-app path detection (`antigravity`, `antigravity-cli`, `antigravity-ide`) across session transcript discovery, SQLite database lookup, and model catalog resolution.
- Isolated subagent flat Codex relay sequence (`subagentMode: "codex_relay"` default and `scripts/subagent-relay.mjs`) so subagents relay through sibling handoffs without creating top-level conversations.
- Schema v2 incremental SQLite FTS5 history index (`lib/history-index.mjs`) with orphan GC cleanup, SQL `step_type` pushdown filtering, and chronological sort options.
- Automatic verbatim recent user message injection for Codex-style `seamlessMode` handoffs (`extractRecentUserMessages` / `formatRecentUserMessagesSection`), plus L1 continuation-seed ranking demotion and multi-term OR fallback in `lib/history-index.mjs`.
- Modular Sidecar UI architecture (`sidecars/handoff/handlers.mjs` and `sidecars/handoff/ui/*`) with `Host` / `Origin` / `Content-Type` request validation and live UI previews.
- GitHub Actions CI matrix across Ubuntu, macOS, and Windows on Node.js 20, 22, and 24.
- `CONTRIBUTING.md`, `scripts/sync-locales.mjs`, `.gitattributes`, side panel preview screenshots, and modularized test suites (`tests/helpers.mjs` and `tests/suites/*.test.mjs`).

### Changed
- Expanded `hooks/guard-transcript.js` and `lib/context-report.mjs` catalog and protobuf resilience across Antigravity builds and fallback transcript streams.
- Updated `locales/zh/plugin.json` with a localized Chinese `description` and kept static English/Chinese assets synchronized via `scripts/sync-locales.mjs`.

## [2.0.0] - 2026-11-26

### Added
- Initial release of **Antigravity Context Relay** (formerly Antigravity Auto Handoff) with zero external runtime dependencies.
- Live context window monitor side panel featuring a 100-dot 1% usage grid, 14-category breakdown, checkpoint status, context file list, and CLI-compatible text report export.
- Configurable **Soft Advisory → Hard Takeover** dual-watermark trigger zones (`budget_ratio`, `limit_ratio`, `fixed`, and `modelOverrides`) enforced by `PreInvocation` and `Stop` hooks.
- FTS5 dual-zone digest history index, persistent lineage registry (`chains.json`), `PreToolUse` full-transcript read guard, and `handoff_*` MCP tools (`handoff_timeline`, `handoff_list_chain`, `handoff_search_chain`, `handoff_search`, `handoff_slice`).
- Full English and Chinese bilingual isolation (`locales/en/` vs `locales/zh/`, `prompts/` vs `prompts/zh/`, `sidecars/handoff/locales/{en,zh}.json`) with a live `EN/ZH` UI switcher and `--lang` installer flag.
- Codex-style `seamlessMode` (`codex-seamless` template) and safe `autoArchivePrevious` lifecycle support.
