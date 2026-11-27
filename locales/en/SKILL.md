---
name: handoff
description: >-
  Use when receiving `[AUTO_HANDOFF_TRIGGERED]` or `[AUTO_HANDOFF_ADVISORY]`, or when the user invokes `/handoff` (or asks to summarize and hand off to a new conversation). Generates a high-fidelity structured summary and runs the handoff script to open a continuation conversation preserving the original title with `(Part N)`.
---

# Context Relay (Structured Summary & Continuation Session)

## When to Run

1. **Hard Takeover (`[AUTO_HANDOFF_TRIGGERED]`)**: Injected by `PreInvocation` or `Stop` upon reaching the hard threshold (default `90%` of request budget) or detecting native compaction (`compacted=true`). If mid-way through a multi-step task, **pause the task immediately in place** and complete the handoff first.
2. **Soft Advisory (`[AUTO_HANDOFF_ADVISORY]`)**: Injected once on the first `PreInvocation` inside the soft zone (default `80%–90%`). Do not interrupt an in-flight atomic edit or verification; once the current sub-task wraps up or before starting the next large phase, proactively execute the steps below to hand off cleanly.
3. **Remind-Only Mode (`remind_only`)**: When receiving `[AUTO_HANDOFF_SOFT_REMINDER]` or `[AUTO_HANDOFF_REMINDER]`, do not auto-create a new conversation; finish cleanly and remind the user at the end of your reply that they can run `/handoff`, unless the user explicitly asks to hand off now.
4. **Manual Trigger**: The user sends `/handoff` or explicitly asks to summarize and continue in a new conversation.
5. **Configuration, State & Subagent Policy**: User settings and per-session state live in `~/.gemini/context-relay/config.json` and `~/.gemini/context-relay/state.json` (decoupled from the plugin folder, with automatic non-destructive migration from legacy `~/.gemini/auto-handoff/`, so upgrades preserve settings). By default `subagentMode: "codex_relay"` keeps subagent sessions on a flat parent-mediated Codex relay sequence (receiving `[AUTO_HANDOFF_SUBAGENT_RELAY]` / `[AUTO_HANDOFF_SUBAGENT_ADVISORY]` and returning `[SUBAGENT_RELAY_REQUIRED]` instead of calling `handoff.mjs` / `CreateConversation`), and transcript/DB lookup supports `antigravity`, `antigravity-cli`, and `antigravity-ide`.

## Execution Steps

### Step 1: Resolve and Read the Active Summary Template (Supports Presets & Chain Inheritance)
- If `[AUTO_HANDOFF_TRIGGERED]` or `[AUTO_HANDOFF_ADVISORY]` already provides the template path, read that file directly.
- For manual `/handoff` (or `/handoff <template>`, e.g. `/handoff research`, `coding-strict`), run this single command to resolve the effective template (automatically inherits from parent/root conversations, or falls back to global default):
  ```bash
  node "<PLUGIN_ROOT>/scripts/handoff.mjs" --resolve-prompt [--template "<name or id>"]
  ```
- Follow the returned template structure strictly (**especially verbatim preservation of the last user input, user hard constraints, plan outline, and reference URLs; anchor on the original root goal across multi-generation chains without shrinking it**).

### Step 2: Write the High-Fidelity Summary (Including Complementary Episode Digest)
Write structured Markdown into the current session's scratch folder (`<Artifact Directory Path>/scratch/handoff_summary.md`):
- **Main Body (Handoff Brief)**: Preserve exact file paths, line numbers, commands, config values, error stacks, external reference links, the **verbatim last user input**, key historical constraints, current conversation ID, and old `transcript.jsonl` path; ensure the **first priority for the incoming model is unmistakable: align with the Original Root Goal and continue the remaining work immediately**.
- **Trailing `<!-- EPISODE_DIGEST -->` Section (~1k–3k words)**: Focus purely on **what happened in this specific generation** (phase progression, key user decisions in this session, investigation trail, and dead ends). `handoff.mjs` extracts this block, enriches it with an objective transcript line skeleton, saves it to `~/.gemini/context-relay/digests/<id>.md`, and indexes it in SQLite FTS5 **without injecting it into the next conversation**.
- **Codex-Style Seamless Mode (`seamlessMode` / `codex-seamless`)**: When seamless mode or `codex-seamless` is active, write a fast, concise ~400–1,000 word working-memory brief with exact file paths, symbol names, and line-range anchors to prevent re-reading entire files; **no long manual `<!-- EPISODE_DIGEST -->` is required** (`handoff.mjs` still extracts an objective transcript skeleton automatically).
- If the conversation experienced native compaction (`compacted=true`), note early modules that the incoming session should verify with `handoff_search`.

### Step 3: Run the Handoff Script to Create the Continuation Conversation
Run `scripts/handoff.mjs` under the plugin directory (the exact absolute path is included in `[AUTO_HANDOFF_TRIGGERED]`, or at `~/.gemini/config/plugins/context-relay/scripts/handoff.mjs`; pass `--template "<name or id>"` if the user specified one for `/handoff`; optional flags `--seamless` / `--no-seamless` and `--archive-previous` / `--no-archive-previous` override `~/.gemini/context-relay/config.json`; if a sandbox blocks `ANTIGRAVITY_LS_ADDRESS`, re-run outside the sandbox):

```bash
node "<PLUGIN_ROOT>/scripts/handoff.mjs" --summary-file "<Artifact Directory Path>/scratch/handoff_summary.md" [--template "<name or id>"]
```

The script automatically:
1. Queries the built-in context report for the active model and `compacted` state;
2. Splits out `<!-- EPISODE_DIGEST -->`, attaches an objective `transcript.jsonl` line skeleton, writes `~/.gemini/context-relay/digests/<oldId>.md`, and keeps the clean handoff brief in `handoff_summary.md`;
3. Calls `GetConversation` to read the original title, `projectId`, `environmentId`, and `tags`, computing the continuation title (`<Title>` -> `<Title> (Part 2)` -> `<Title> (Part 3)`, or the localized Chinese suffix when `language` is `zh`);
4. Calls `CreateConversation` to spawn the new conversation, delivers the handoff brief (or a compact invisible-continuation directive frame when `seamlessMode` / `codex-seamless` is active) + recall guide, persists lineage/digest/template bindings into the chain registry, updates the `history-index.db` FTS5 index, and (when `autoArchivePrevious` is enabled) safely archives the previous conversation via `UpdateConversation` only after link persistence succeeds.

### Step 4: Return the Link & Progressive Recall Conventions
- Parse the script JSON output and present the clickable link: `[<newTitle>](conversation://<newConversationId>)`.
- Briefly state the saved summary and episode digest paths, ask the user to switch to the new conversation, and stop expanding the original task in the old conversation.
- Recall conventions for the incoming session:
  - **When to recall**: When the user asks about earlier turns/decisions, when the summary omits required details, when suspecting native compaction, or when a new conversation touches a prior project — verify via MCP tools first (never guess).
  - **When not to recall transcripts**: For live codebase or file state, read workspace files or run commands directly.
  - **Progressive funnel & guardrail**: **Never read full `transcript*.jsonl` files directly**; start with `handoff_timeline` (overview of chain episode digests or single-session turn timeline) / `handoff_list_chain`, narrow down with `handoff_search_chain` / `handoff_search` (supports `scope="digests"`, `types="chat_only"`, `order="newest"`, `includeFull: true`), and finish with `handoff_slice` (one-line tool summaries by default).
