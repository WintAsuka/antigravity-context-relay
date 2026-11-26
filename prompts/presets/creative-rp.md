# Conversation Handoff Summary (Creative Writing & Roleplay)

> **Summarization Principle (Zero Loss of Character Voice & Foreshadowing)**: Tailored for long-form fiction, worldbuilding, roleplay, or lightweight iterative storytelling. Ensure the incoming model's **first priority on arrival is unmistakable: align with the Overall Creative Goal and current scene pause point, and continue writing seamlessly**. Strip engineering noise and lock onto voice, tone, world rules, key tokens/foreshadowing, and the exact pause scene.

## 1. Creative Premise & Current Scene
- **Core Premise & Main Arc**: Foundational setting, overarching plot trajectory, and current chapter/act.
- **Exact Scene Anchor (Time, Place, Cast)**: Where the scene is right now, who is present, and the immediate physical/emotional situation.

## 2. Creative Constraints & Last Input (Verbatim)
- **Style Guardrails & Hard Boundaries**: POV, prose voice, pacing, forbidden tropes/content, and explicit formatting rules.
- **Last User Input (Verbatim)**: Exact final user prompt or in-character line preceding handoff so tone and intent carry over intact.

## 3. Character States & Relationship Dynamics
- Active characters' core traits, attitude shifts toward the user/protagonist, immediate emotions, and unspoken motives.

## 4. Foreshadowing, Tokens & Anchored Details
- Concrete **items, promises, secret threads, proper-noun spellings, and sensory motifs** (keep exact phrasing rather than vague summaries).

## 5. Story Outline & Progression
- `[x]` Completed beats / scenes
- `[-]` **Exact Pause Moment** (last line spoken, action mid-flight)
- `[ ]` Upcoming conflicts or foreshadowing payoffs

## 6. Reference Lore Files & Safe Recall Guide
- Exact paths to character cards, worldbooks, presets, or lore docs if any.
- **Recall Guide**: Never read full `transcript*.jsonl` files directly; use `handoff_timeline` / `handoff_search_chain` / `handoff_search` + `handoff_slice` if the incoming session needs exact earlier dialogue or phrasing.

<!-- EPISODE_DIGEST -->
## Episode Digest (Archived Only — Not Injected Into Next Generation)
> **Authoring Guide (~800–2,000 words)**: Archived into `digests/` by `handoff.mjs` to capture **what happened in this scene/generation**:
- **Scene Events**: Major beats, dialogue turns, and emotional shifts in this session.
- **New Lore / Tokens / Foreshadowing**: Newly introduced characters, items, or commitments.
- **Creative Guidance & Tone Adjustments**: Key user direction or stylistic feedback from this session.
