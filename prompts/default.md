# Conversation Handoff Summary (General Purpose)

> **Summarization Principle (Multi-Generation Anchoring)**: Do not skimp on high-signal context. The core purpose of this handoff is to let the incoming model **immediately understand the Original Root Goal and resume advancing the remaining tasks** on first read. When handing off from an earlier continuation session, anchor the Original Goal, User Hard Constraints, and Plan Outline directly to the root requirements so details never erode across generations.

## 1. Original Goal & Generation Lineage
- **Original Root Goal**: State in one crisp sentence the ultimate objective the user initiated this conversation chain to achieve.
- **Current Stage & Generation**: Specify which phase of the overall work is underway and which generation of the continuation chain this is.

## 2. User Hard Constraints & Key Inputs
- **Hard Constraints** (highest priority — must never be violated in the new session): List every explicit prohibition, tool/subagent rule, workflow requirement, language/formatting rule, and commit/safety boundary set by the user.
- **Key Historical Inputs**: Summarize past user messages or pivots that changed direction, refined scope, or set acceptance criteria.
- **Last User Input (Verbatim)**:
  - Quote the exact final user message that preceded this handoff verbatim (inside a blockquote or fenced block).
  - Only if that message embedded >2,000 words of raw logs or pasted files, keep the full instruction head/tail and point to `handoff_search` / `handoff_slice` for the raw payload.

## 3. Plan Outline & Progress Checklist
- List the active execution plan with status markers:
  - `[x]` Completed steps
  - `[-]` **In-progress / exact pause point**
  - `[ ]` Remaining upcoming steps

## 4. Completed Work & Exact Artifacts
- Itemize completed edits, creations, installations, and verifications with exact absolute file paths, symbol names, line ranges, config keys/values, and observed run outputs.

## 5. Technical Decisions & Dead Ends
- **Key Choices**: Why Option A was chosen over Option B (preserve the rationale).
- **Dead Ends & Pitfalls**: Approaches tried and rejected, errors hit, sandbox/environment limits, and verified workarounds so the next session never repeats them.

## 6. References, Links & External Sources
- Collect all inspected web URLs, official doc paths, local specs/source paths, and their key takeaways.

## 7. Pause Point & Immediate Next Actions
- **Current Pause State**: Exactly where execution stopped, any unanswered user questions, or unclosed errors.
- **First Action Upon Resuming**: Ordered concrete actions the incoming session should execute first.

## 8. Lineage & Safe Recall Instructions
- Previous conversation ID (`conversation://<id>`), old `transcript.jsonl` path, and handoff summary archive path.
- **Reminder: Never run full-file reads on old `transcript.jsonl` / `transcript_full.jsonl` files. If earlier verbatim quotes, rationale, or parameters are missing below, verify first using `handoff_timeline`, `handoff_list_chain`, `handoff_search_chain` / `handoff_search` (use `includeFull: true` if needed), and `handoff_slice` (always read live workspace files for current code state).**

<!-- EPISODE_DIGEST -->
## Episode Digest (Archived Only — Not Injected Into Next Generation)
> **Authoring Guide (~1,000–3,000 words)**: `handoff.mjs` automatically splits this block out, appends an objective line-number skeleton, and archives it under `~/.gemini/context-relay/digests/` for fast cross-generation search **without consuming the next session's context**. Focus strictly on **what happened in this specific generation**:
- **Phase Progression**: Chronological arc of what was tackled and key turning points in this session.
- **User Decisions & Pivots in This Generation**: Verbatim/key user instructions and sign-offs given during this session.
- **Investigation Trail & Dead Ends**: Debugging steps, error symptoms, ruled-out paths, and root causes found.
- **Files & Verification Log**: Files created/modified and verification commands with observed results from this session.
