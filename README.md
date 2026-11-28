# Antigravity Context Relay

[中文文档](README.zh-CN.md)

A **standalone, zero-dependency** context monitor, dynamic auto-handoff controller, multi-template prompt manager, and transcript search/slice MCP plugin for **Google Antigravity** (Desktop, `antigravity-ide`, and CLI `antigravity-cli`).

**Project Goal**: Make **long-running autonomous task execution** in Antigravity reliable across **multi-million-token workflows (2M–3M+ cumulative tokens)**. Instead of letting Antigravity's opaque native compaction overwrite earlier context mid-run and derail multi-phase work, **Context Relay** turns long tasks into a clean, inspectable chain of continuation sessions (`<Title> (Part 2)` → `(Part 3)` → … in English, or `<Title> (续1)` → `(续2)` → … in Chinese) so unattended runs stay on track.

## Preview

<table>
  <tr>
    <th align="center">Context Monitor &amp; Dual Watermark</th>
    <th align="center">Chain History &amp; FTS5 Search</th>
  </tr>
  <tr>
    <td align="center"><img src="assets/screenshot-monitor.png" alt="Context Relay Monitor Side Panel" width="380"></td>
    <td align="center"><img src="assets/screenshot-history.png" alt="Context Relay Chain History and FTS5 Search Side Panel" width="380"></td>
  </tr>
</table>

## Why Context Relay (vs. Native Compaction)

| Dimension | Antigravity Native Compaction | Antigravity Context Relay |
|---|---|---|
| **Handoff Threshold** | Hard-coded policy caps per model profile (often 128K / 256K / 512K) that frequently ignore custom overrides. | Fully user-controlled **Soft Advisory → Hard Takeover** zones (e.g. `80% – 90%`) or single-point caps via side panel or `config.json`: `%` of `request_budget_tokens`, `%` of native window, fixed token range, and per-model overrides (`modelOverrides`). |
| **Summary Prompt Freedom** | Locked internal prompt templates (some profiles delegate summarization to smaller models or inject self-limiting `RESUME RULES` telling the agent not to re-read files or run `git diff`). | 5 built-in scenario presets (including `codex-seamless`) + unlimited custom templates stored in `~/.gemini/context-relay/prompts/`, editable in the side panel, selectable via `/handoff <template>`, and inherited across `(Part N)` / `(续N)` chains. |
| **History & Lineage Protection** | Evicts raw tool outputs from active history; repeated compactions cause `summary(summary)` drift until early segments are effectively lost. | Never mutates raw transcripts. Persists full lineage in `~/.gemini/context-relay/chains.json` and exposes `handoff_timeline` / `handoff_list_chain` / `handoff_search_chain` / `handoff_search` / `handoff_slice` MCP tools (with a `PreToolUse` full-read guard) for lossless on-demand recall. |
| **Prefix Cache & Cost Behavior** | Rewrites earlier prompt history in-place mid-session, immediately invalidating prefix caches (`cache_read_tokens → 0`) and often triggering redundant full-file re-reads. | Keeps prefix append-only and cache-stable throughout each generation; cleanly rolls over at your chosen sweet-spot watermark with exact file/line maps so the next generation avoids blind re-read thrashing. |
| **Long-Horizon Relay** | Can stall mid-loop or drift off constraints after repeated inline checkpoints. | Automatically pauses mid-task (`PreInvocation`) or at turn end (`Stop`), writes an anchored summary, spawns `<Title> (Part N)` (or `(续N)` in Chinese mode) inheriting title/model/project/permissions, and dispatches the continuation prompt immediately. |

## Key Features

- **Zero External Dependencies**: Pure Node.js ESM (`>=20`, SQLite decoding via built-in `node:sqlite` on Node 22.5+, automatic `transcript.jsonl` fallback on older runtimes). No Python required, no `npm install`.
- **Clean English / Chinese Isolation & One-Click Switching**:
  - Repository defaults to pure English (`"language": "en"`), keeping English and Chinese assets completely separated across static host manifests (`locales/en/` vs `locales/zh/`), built-in summary templates (`prompts/` vs `prompts/zh/`), Sidecar locale packs (`sidecars/handoff/locales/{en,zh}.json`), hook messages, MCP compact outputs, and continuation title conventions (`(Part 2)` → `(Part 3)` vs `(续1)` → `(续2)`).
  - Switch anytime with the top-bar `ZH` / `EN` button in the side panel (automatically updates `~/.gemini/context-relay/config.json` and syncs `plugin.json`, `rules/AGENTS.md`, and `skills/handoff/SKILL.md`), or install directly in Chinese via `node scripts/install.mjs --lang zh`. Cross-language handoffs smoothly convert title numbering between `(Part N)` and `(续N)`.
- **Decoupled User State, Legacy Migration & Multi-App Support**: User settings (`~/.gemini/context-relay/config.json`), runtime state (`~/.gemini/context-relay/state.json`), chains, digests, custom templates, FTS5 index, and model catalog all live outside the plugin install folder so upgrades never overwrite your data. Existing `~/.gemini/auto-handoff/` data is automatically and non-destructively migrated on first load or install. Session discovery works across `antigravity` (Desktop), `antigravity-cli`, and `antigravity-ide`.
- **Live Context Monitor & Telemetry/Quota Panel**: Includes a 100-dot 1% usage grid, 14-category breakdown, checkpoint status, context file list, CLI-compatible `Copy as text` report, live handoff watermark bar, lineage pill strip, one-click `/handoff`, and a 2×2 **Telemetry & Quota** card (12-turn prompt cache hit trend with `cache_read / (uncached + cache_creation + cache_read)` formula popover, latest + session-average TPS & TTFT with an estimated 5-minute cache warmth countdown, model quota bar with reset countdown, and public-rate API cost/savings estimate).
- **Warm Handoff Lineage Metrics**: Continuation handoffs record `seedTokens`, `modelInherited`, and `cacheWarmAtHandoff` in `~/.gemini/context-relay/chains.json`, emit a `cacheWarning` if model inheritance falls back, and display seed-size and warm/cold relay badges in the **Chain History** tab.
- **Zero-Lag Mid-Task & Turn-End Detection**:
  - **Live tail-step accounting**: `lib/context-report.mjs` counts newly completed `PLANNER_RESPONSE` and tool outputs written to SQLite after the last `gen_metadata` snapshot so `PreInvocation` detects crossings immediately after heavy tool calls.
  - **`PreInvocation` + `Stop` dual guard**: Pauses in-progress tool loops mid-task (`PreInvocation`) and catches final-reply crossings (`Stop` on `NO_TOOL_CALL`) before waiting for another user message.
- **Configurable Dual-Watermark Trigger Zones**: Configure a **Soft Advisory → Hard Takeover** interval (default `80% – 90%` of `request_budget_tokens`) across `% of request_budget_tokens`, `% of native limit_tokens`, fixed token ceilings (`fixedSoftThresholdTokens` – `fixedThresholdTokens`), or per-model overrides (`modelOverrides` supporting both numbers and `{ soft, hard }`). Entering the soft zone nudges the agent once (without interrupting mid-step edits) so it can finish the current milestone and proactively hand off cleanly; crossing the hard threshold or triggering native `compacted=true` immediately enforces takeover via `PreInvocation` + `Stop` (`continue` or `remind_only` mode). Set soft equal to hard to collapse back to single-point triggering.
- **Multi-Template Prompt Manager & Chain Inheritance**:
  - Ships with **5 built-in scenario presets**:
    - `default`: General-purpose structured template (anchored root goal, hard constraints, verbatim last user input, plan checklist, file/line map, dead ends, references, and next step).
    - `coding-strict`: Software engineering & debugging (repo state, API contracts, verification outputs, dead ends).
    - `research-writing`: Technical research & long-form writing (research questions, outline progress, verified URLs/sources, open gaps).
    - `creative-rp`: Creative writing & interactive storytelling (world rules, character states, plot threads/tokens, style constraints).
    - `codex-seamless`: Ultra-concise Codex-style working memory (~400–1,000 words, anti-re-read anchors, no manual `<!-- EPISODE_DIGEST -->` required) paired with `seamlessMode` for fast invisible continuation while retaining `(Part N)` / `(续N)` titles.
  - Create, clone, edit, and delete unlimited custom templates persisted in `~/.gemini/context-relay/prompts/`.
  - **Per-chain inheritance**: Binding a template to a conversation (in the side panel or via `/handoff <template>`) automatically inherits down to `(Part 2)`, `(Part 3)`, ..., unless changed.
- **Anti-Bloat Transcript Retrieval (`mcp/history-server.mjs` + `PreToolUse` guard + Persistent Chain Registry)**:
  - Stores multi-generation handoff lineage permanently in `~/.gemini/context-relay/chains.json`.
  - Blocks unbounded full-file reads of `transcript*.jsonl` via `PreToolUse`.
  - Exposes `handoff_timeline`, `handoff_list_chain`, `handoff_search_chain`, `handoff_search`, and `handoff_slice` MCP tools (plus a visual Chain History tab in the side panel) with standard MCP `instructions` and proactive retrieval rules in `rules/AGENTS.md`.

## Recommended Pairings

- **Antigravity Desktop**: Combine **Context Mode** (stops huge command/file dumps at the source) + **Context Relay** (monitors real token budgets and hands off cleanly before native compaction amnesia).
- **Antigravity CLI (`agy`)**: Can also be paired with **billion-context** (`bili antigravity`) for in-session incremental pruning, using Context Relay as the outer cross-session handoff layer.

## Installation

### One-Line CLI Install (`agy`)

```bash
agy plugin install https://github.com/WintAsuka/antigravity-context-relay
```

### From Source (Recommended for Chinese Mode / Desktop Customization)

```bash
git clone https://github.com/WintAsuka/antigravity-context-relay.git
cd antigravity-context-relay

# Copy into ~/.gemini/config/plugins/context-relay (default pure English; automatically migrates legacy ~/.gemini/auto-handoff/ data)
node scripts/install.mjs

# Or install with Chinese UI, rules, skills, prompt templates, and (续N) continuation naming
node scripts/install.mjs --lang zh
```

> [!NOTE]
> On Windows, Antigravity Desktop's Go plugin scanner may skip directory junctions created by `--link`. Prefer the default copy installation (`node scripts/install.mjs`) for Desktop use; `--link` is available for Unix symlinks or local debugging.

Restart Antigravity Desktop, enable **Context Relay** in Customizations, and open **Context Relay** in the right side pane (`AUX_PANE`).

## Configuration (`~/.gemini/context-relay/config.json`)

User settings are persisted in `~/.gemini/context-relay/config.json` and per-session trigger state in `~/.gemini/context-relay/state.json` (existing `~/.gemini/auto-handoff/` files are automatically migrated non-destructively, and the plugin directory's `config.json` serves only as the initial default template / legacy fallback). All settings can be edited visually in the side panel or directly in `~/.gemini/context-relay/config.json`:

| Field | Default | Description |
|---|---|---|
| `language` | `"en"` | `"en"` (pure English UI/prompts/`(Part N)` titles) or `"zh"` (Chinese UI/prompts/`(续N)` titles) |
| `mode` | `"continue"` | `"continue"` (auto-create continuation chat) or `"remind_only"` (notify only) |
| `thresholdMode` | `"budget_ratio"` | `"budget_ratio"`, `"limit_ratio"`, or `"fixed"` |
| `softBudgetRatio` | `0.8` | Soft advisory ratio (`0.1` – `1.0`, `<= budgetRatio`); set equal to `budgetRatio` for single-point triggering |
| `budgetRatio` | `0.9` | Hard takeover ratio (`0.1` – `1.0`) when using ratio modes |
| `fixedSoftThresholdTokens` | `160000` | Soft advisory token threshold when `thresholdMode` is `"fixed"` |
| `fixedThresholdTokens` | `200000` | Hard takeover token ceiling when `thresholdMode` is `"fixed"` |
| `fallbackThresholdTokens` | `200000` | Fallback if neither budget nor limit can be resolved |
| `minThresholdTokens` | `80000` | Minimum threshold floor for ratio-based budgets |
| `retriggerDeltaTokens` | `30000` | Cooldown token delta before re-triggering hard takeover in the same session |
| `handoffOnCompacted` | `true` | Immediately trigger handoff if native compaction (`compacted=true`) is detected |
| `seamlessMode` | `false` | Codex-style seamless mode: defaults to `codex-seamless` when global template is `default`, uses a compact invisible continuation frame, and keeps `(Part N)` / `(续N)` titles |
| `autoArchivePrevious` | `false` | Archive the previous conversation via `UpdateConversation` only after creating the continuation session and recording chain links succeed |
| `subagentMode` | `"codex_relay"` | Subagent context policy: `"codex_relay"` (default flat parent-mediated Codex relay in an isolated subagent sequence, never creating top-level chats), `"skip"` (ignore subagent sessions), or `"standard"` (same as main sessions) |
| `skipSubagents` | `false` | Legacy boolean kept synchronized with `subagentMode === "skip"` |
| `modelOverrides` | `{}` | Map of model ID/name pattern -> number (hard threshold, soft scaled) or `{ "soft": N, "hard": M }` |

Environment overrides (backward-compatible with legacy `AUTO_HANDOFF_*` variables):
- `CONTEXT_RELAY_DISABLE=1` (legacy `AUTO_HANDOFF_DISABLE=1`): Disable Context Relay hook checks cleanly (fails open without triggering handoffs or blocking transcript reads).
- `CONTEXT_RELAY_SUBAGENT_MODE` (legacy `AUTO_HANDOFF_SUBAGENT_MODE`): Override `subagentMode` (`codex_relay`, `skip`, or `standard`).
- `CONTEXT_RELAY_DATA_DIR` (legacy `AUTO_HANDOFF_DATA_DIR`): Override the user state directory (defaults to `~/.gemini/context-relay`).
- `CONTEXT_RELAY_THRESHOLD` (legacy `AUTO_HANDOFF_THRESHOLD`): Force an explicit numeric token threshold (or `"soft-hard"` range like `"120000-150000"`).
- `CONTEXT_RELAY_SOFT_THRESHOLD` (legacy `AUTO_HANDOFF_SOFT_THRESHOLD`): Optional explicit soft advisory token threshold when `CONTEXT_RELAY_THRESHOLD` is a single number.
- `CONTEXT_RELAY_DRY_RUN=1` (legacy `AUTO_HANDOFF_DRY_RUN=1`): Evaluate threshold without writing `state.json`.
- `CONTEXT_RELAY_RECENT_USER_CHARS` (legacy `AUTO_HANDOFF_RECENT_USER_CHARS`): Character budget for verbatim recent user message excerpts in seamless mode.

## Testing & Contributing

```bash
node tests/run-tests.mjs
```

For contributors editing `locales/en/*`, run `npm run sync-locales` to keep root `plugin.json`, `rules/AGENTS.md`, and `skills/handoff/SKILL.md` byte-for-byte identical to `locales/en/*` (or `node scripts/sync-locales.mjs --check` to verify).

## Credits & Attribution

- The live context protobuf decoder (`lib/context-report.mjs`) and the Context Monitor panel layout (`sidecars/handoff/main.mjs`, `sidecars/handoff/handlers.mjs`, `sidecars/handoff/ui/*`) are ported to Node.js and adapted from **[antigravity-desktop-context](https://github.com/dimitr-io/antigravity-desktop-context)** by **Dimitrios Ioannidis** (MIT License).

## License

[MIT](LICENSE)
