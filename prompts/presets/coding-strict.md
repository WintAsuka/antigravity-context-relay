# Conversation Handoff Summary (Engineering & Debugging)

> **Summarization Principle (Zero-Hallucination Code Handoff)**: Tailored for multi-file coding, refactoring, and debugging. Ensure the incoming model's **first priority on arrival is unmistakable: align with the Engineering Root Goal, pinpoint the exact pause state, and immediately continue implementation/debugging**. Prioritize exact file paths, line numbers, symbol signatures, CLI commands, and error stacks, anchoring on the root engineering constraints across continuation chains.

## 1. Engineering Goal & Repository Baseline
- **Original Engineering Goal**: Core feature, fix, or architectural target and current milestone.
- **Workspace & Runtime Baseline**: Working directory, Git branch/uncommitted changes, runtime/virtual environments (Node/Python versions and paths), and sandbox/permission boundaries.

## 2. User Hard Constraints & Last Input (Verbatim)
- **Coding Guardrails & Process Rules**: Protected paths, naming/style rules, test requirements, subagent rules, and commit policies.
- **Key Prior Directives**: User quotes or decisions that altered architecture or acceptance criteria.
- **Last User Input (Verbatim)**: Exact final user message preceding handoff (if >2,000 words of logs were attached, keep complete instructions head/tail and note `handoff_search` retrieval).

## 3. Architecture Plan & Implementation Checklist
- `[x]` Completed modules
- `[-]` **Current coding / debugging pause point**
- `[ ]` Pending modules and acceptance checks

## 4. Code Changes & Interface Contracts
- **Modified / Created Files**: Absolute paths, touched functions/classes, line ranges, parameter/schema changes.
- **Config & Dependency Changes**: Environment variables, config keys, new packages, and sync/install target paths.

## 5. Verification Status, Stack Traces & Dead Ends
- **Executed Commands & Results**: Unit tests, builds, or checks actually run after the latest edit (distinguish verified passes from unverified steps).
- **Open Errors & Gotchas**: Full error messages and reproduction conditions.
- **Dead Ends**: Failed or rejected approaches and why they must not be retried.

## 6. Reference Sources & External Links
- Referenced internal module paths, official API/SDK docs, or external repositories.

## 7. Immediate Next Steps & Safe Recall Guide
- **Immediate Action**: Exact next file/section to read or edit and which verification command to run next.
- **Recall Guide**: Never read full `transcript*.jsonl` files directly; use `handoff_timeline` / `handoff_list_chain` / `handoff_search_chain` / `handoff_search(includeFull=true)` and `handoff_slice` to inspect past errors or turns (read workspace files directly for live code state).

<!-- EPISODE_DIGEST -->
## Episode Digest (Archived Only — Not Injected Into Next Generation)
> **Authoring Guide (~1,000–3,000 words)**: Split out and enriched with an objective line skeleton into `digests/` by `handoff.mjs` to record **what happened during this coding/debugging generation**:
- **Debugging & Investigation Trail**: Modules inspected and root causes discovered in this session.
- **Files Touched & Contract Changes**: Code changes and observed test/build outputs from this session.
- **Errors & Ruled-Out Paths**: Stack traces encountered, failed attempts, and why they were dropped.
- **Key Engineering Sign-Offs**: Explicit user decisions on architecture, naming, or constraints in this session.
