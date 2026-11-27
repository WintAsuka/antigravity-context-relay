# Seamless Working Memory (Codex Style)

> **Authoring Guide (~400–1,000 words)**: Keep this brief ultra-concise and high-density so the incoming session continues seamlessly without recapping or re-reading entire files. **No manual `<!-- EPISODE_DIGEST -->` section is required** (`handoff.mjs` extracts an objective transcript skeleton automatically for search).

## 1. Objective & Active State
- **Original Root Goal**: One crisp sentence stating the user's end objective across the chain.
- **Current Stage & Pause Point**: Exact milestone in progress and where execution paused.

## 2. Hard Constraints & Last User Input
- **Non-Negotiable Rules**: Explicit user prohibitions, formatting/language rules, environment/tool limits, and commit boundaries.
- **Last User Input (Verbatim)**: Exact final user message preceding handoff (if >2,000 words of raw logs were attached, keep complete instructions head/tail and point to `handoff_search` / `handoff_slice`).

## 3. Exact Code / Artifact Anchors (Anti-Re-Read)
- **Touched Files & Next Targets**: Exact absolute file paths, symbol names, and line ranges to inspect or edit next (so the incoming turn uses bounded line reads or `ctx_search` instead of re-reading entire files).
- **Verified Results & Dead Ends**: Commands/checks verified after the latest edit, exact error strings if open, and rejected approaches that must not be retried.

## 4. Immediate Next Action
- **Execute Immediately**: Concrete next action(s) in priority order; resume directly without meta-talk about handoffs or summaries.
