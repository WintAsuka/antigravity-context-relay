# Antigravity Auto Handoff

[中文文档](README.zh-CN.md)

A **standalone, zero-dependency** context monitor, dynamic auto-handoff controller, multi-template prompt manager, and transcript search/slice MCP plugin for **Google Antigravity** (Desktop & CLI).

Instead of waiting for Antigravity's lossy native checkpoint compaction ("compaction amnesia") to overwrite early decisions and constraints, Auto Handoff monitors live token accounting inside the side panel, pauses mid-task or at turn end before compaction hits, writes a structured handoff summary that preserves your original goal, constraints, outline, references, and verbatim last user prompt, and spawns a clean continuation conversation (`<Title> (续1)`) that inherits the original title, model, project, permissions, and template binding.

## Key Features

- **Zero External Dependencies**: Pure Node.js ESM (`>=20`, SQLite decoding via built-in `node:sqlite` on Node 22.5+, automatic `transcript.jsonl` fallback on older runtimes). No Python required, no `npm install`.
- **Live Context Monitor Panel**: Includes a 100-dot 1% usage grid, 14-category breakdown, checkpoint status, context file list, CLI-compatible `Copy as text` report, live handoff watermark bar, lineage pill strip, and one-click `/handoff`.
- **Zero-Lag Mid-Task & Turn-End Detection**:
  - **Live tail-step accounting**: `lib/context-report.mjs` counts newly completed `PLANNER_RESPONSE` and tool outputs written to SQLite after the last `gen_metadata` snapshot so `PreInvocation` detects crossings immediately after heavy tool calls.
  - **`PreInvocation` + `Stop` dual guard**: Pauses in-progress tool loops mid-task (`PreInvocation`) and catches final-reply crossings (`Stop` on `NO_TOOL_CALL`) before waiting for another user message.
- **Configurable Dynamic Thresholds**: Trigger by `% of request_budget_tokens` (default `75%`), `% of native limit_tokens`, fixed token ceiling, or per-model overrides, plus optional `compacted` fallback trigger (`continue` or `remind_only` mode).
- **Multi-Template Prompt Manager & Chain Inheritance**:
  - Ships with **4 built-in scenario presets**:
    - `default`: General-purpose structured template (anchored root goal, hard constraints, verbatim last user input, plan checklist, file/line map, dead ends, references, and next step).
    - `coding-strict`: Software engineering & debugging (repo state, API contracts, verification outputs, dead ends).
    - `research-writing`: Technical research & long-form writing (research questions, outline progress, verified URLs/sources, open gaps).
    - `creative-rp`: Creative writing & interactive storytelling (world rules, character states, plot threads/tokens, style constraints).
  - Create, clone, edit, and delete unlimited custom templates persisted in `~/.gemini/auto-handoff/prompts/`.
  - **Per-chain inheritance**: Binding a template to a conversation (in the side panel or via `/handoff <template>`) automatically inherits down to `(续1)`, `(续2)`, ..., unless changed.
- **Anti-Bloat Transcript Retrieval (`mcp/history-server.mjs` + `PreToolUse` guard + Persistent Chain Registry)**:
  - Stores multi-generation handoff lineage permanently in `~/.gemini/auto-handoff/chains.json`.
  - Blocks unbounded full-file reads of `transcript*.jsonl` via `PreToolUse`.
  - Exposes `handoff_list_chain`, `handoff_search_chain`, `handoff_search`, and `handoff_slice` MCP tools (plus a visual History Chain & Slicer tab in the side panel) with standard MCP `instructions` and proactive retrieval rules in `rules/AGENTS.md`.

## Recommended Pairings

- **Antigravity Desktop**: Combine **Context Mode** (stops huge command/file dumps at the source) + **Auto Handoff** (monitors real token budgets and hands off cleanly before native compaction amnesia).
- **Antigravity CLI (`agy`)**: Can also be paired with **billion-context** (`bili antigravity`) for in-session incremental pruning, using Auto Handoff as the outer cross-session handoff layer.

## Installation

```bash
git clone https://github.com/WintAsuka/antigravity-auto-handoff.git
cd antigravity-auto-handoff

# Copy into ~/.gemini/config/plugins/auto-handoff (recommended; preserves existing config.json & user templates)
node scripts/install.mjs
```

> [!NOTE]
> On Windows, Antigravity Desktop's Go plugin scanner may skip directory junctions created by `--link`. Prefer the default copy installation (`node scripts/install.mjs`) for Desktop use; `--link` is available for Unix symlinks or local debugging.

Restart Antigravity Desktop, enable **Auto Handoff** in Customizations, and open **Auto Handoff** in the right side pane (`AUX_PANE`).

## Configuration (`config.json`)

All settings can be edited visually in the side panel or directly in `config.json`:

| Field | Default | Description |
|---|---|---|
| `mode` | `"continue"` | `"continue"` (auto-create continuation chat) or `"remind_only"` (notify only) |
| `thresholdMode` | `"budget_ratio"` | `"budget_ratio"`, `"limit_ratio"`, or `"fixed"` |
| `budgetRatio` | `0.75` | Trigger ratio (`0.1` – `1.0`) when using ratio modes |
| `fixedThresholdTokens` | `200000` | Token ceiling when `thresholdMode` is `"fixed"` |
| `fallbackThresholdTokens` | `200000` | Fallback if neither budget nor limit can be resolved |
| `minThresholdTokens` | `80000` | Minimum threshold floor for ratio-based budgets |
| `retriggerDeltaTokens` | `30000` | Cooldown token delta before reminding again in the same session |
| `handoffOnCompacted` | `true` | Immediately trigger handoff if native compaction (`compacted=true`) is detected |
| `modelOverrides` | `{}` | Map of model ID/name pattern -> exact token threshold |

Environment overrides:
- `AUTO_HANDOFF_THRESHOLD`: Force an explicit numeric token threshold.
- `AUTO_HANDOFF_DRY_RUN=1`: Evaluate threshold without writing `.state.json`.

## Testing

```bash
node tests/run-tests.mjs
```

## Credits & Attribution

- The live context protobuf decoder (`lib/context-report.mjs`) and the Context Monitor panel layout (`sidecars/handoff/main.mjs`, `sidecars/handoff/index.html`) are ported to Node.js and adapted from **[antigravity-desktop-context](https://github.com/dimitr-io/antigravity-desktop-context)** by **Dimitrios Ioannidis** (MIT License).

## License

[MIT](LICENSE)
