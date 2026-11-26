# Conversation Handoff Summary (Research & Writing)

> **Summarization Principle (Full Evidence-Chain Continuity)**: Tailored for technical research, trade-off analysis, paper reading, and long-form writing. Ensure the incoming model's **first priority on arrival is unmistakable: align with the Core Research/Writing Goal and immediately continue advancing the outline or filling open evidence gaps**. Preserve research questions, outline status, verified source URLs, and arguments pro/con without dropping root constraints across generations.

## 1. Core Research Questions & Document Goal
- **Original Research / Writing Objective**: Target deliverable, audience, core thesis, or review criteria.
- **Current Stage**: Literature/data gathering, outlining, drafting, or editing/fact-checking.

## 2. User Requirements, Style Rules & Last Input (Verbatim)
- **Formatting & Methodology Rules**: Citation style, Markdown/LaTeX rules, tone/language, strict no-speculation or link-reporting rules.
- **Key Editorial Feedback**: User affirmations, outline changes, or corrections from prior turns.
- **Last User Input (Verbatim)**: Exact final user message preceding handoff.

## 3. Outline & Drafting Progress
- Full confirmed section outline with status markers:
  - `[x]` Finalized / written sections (with file paths)
  - `[-]` **Currently drafting / analyzing section**
  - `[ ]` Remaining sections

## 4. Verified Findings & Comparative Conclusions
- Confirmed factual findings, comparison tables, and agreed conclusions.
- **Unverified Claims & Open Gaps**: Flag findings derived only from abstracts or secondary mentions that still require primary verification.

## 5. References & Verified Source Registry
- Itemized list of inspected URLs, papers/repos, local source paths, and the specific claim each source supports.

## 6. Ruled-Out Leads & Extraction Caveats
- Disproved assumptions, unreliable sources, ineffective search queries, or large-document extraction notes.

## 7. Pause Point, Next Priority & Safe Recall Guide
- **Next Priority**: Which research gap or section the incoming session should tackle first.
- **Recall Guide**: Never read full `transcript*.jsonl` files directly; use `handoff_timeline` / `handoff_list_chain` / `handoff_search_chain` + `handoff_slice` to recover earlier excerpts or wording.

<!-- EPISODE_DIGEST -->
## Episode Digest (Archived Only — Not Injected Into Next Generation)
> **Authoring Guide (~1,000–3,000 words)**: Split out and enriched with an objective line skeleton into `digests/` by `handoff.mjs` to record **what happened during this research/writing generation**:
- **Research Trajectory**: Sources consulted and key comparative findings in this session.
- **Drafting & Revision Progress**: Sections completed and user editorial feedback received.
- **Ruled-Out Leads & Open Questions**: Dead-end queries, unreliable sources, and unresolved gaps.
