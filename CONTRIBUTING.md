# Contributing to Antigravity Context Relay

Thank you for contributing! Please keep the following project conventions in mind before opening a pull request.

## Architecture & Runtime Constraints

- **Zero External Dependencies**: All runtime code (`lib/`, `hooks/`, `mcp/`, `scripts/`, `sidecars/handoff/`) is pure Node.js ESM targeting **Node.js `>=20.0.0`**. Never add external `npm` runtime dependencies or require a build step.
- **Optional `node:sqlite` with Fallback**: SQLite features (`lib/context-report.mjs`, `lib/history-index.mjs`) dynamically import `node:sqlite` (available on Node 22.5+) and must gracefully fall back to `transcript.jsonl` / streaming search when `node:sqlite` is unavailable (e.g. Node 20). Any SQLite-specific tests must also guard on `await import("node:sqlite").catch(() => null)`.
- **Atomic File Writes & Locking**: Shared JSON state (`config.json`, `state.json`, `chains.json`, prompt `registry.json`) is stored under `~/.gemini/context-relay/` (overridable via `CONTEXT_RELAY_DATA_DIR` / `AUTO_HANDOFF_DATA_DIR`) and updated through `lib/file-lock.mjs`.

## Bilingual Isolation & Locale Sync

- **Canonical English Root**: `locales/en/` is the canonical source for the host-facing root manifests:
  - `locales/en/plugin.json` → `plugin.json`
  - `locales/en/AGENTS.md` → `rules/AGENTS.md`
  - `locales/en/SKILL.md` → `skills/handoff/SKILL.md`
- **Sync Before Committing**: Whenever you edit `locales/en/*`, run:
  ```bash
  npm run sync-locales
  ```
  Wait until `plugin.json`, `rules/AGENTS.md`, and `skills/handoff/SKILL.md` match `locales/en/*` byte-for-byte. (Automatic runtime language switching skips `.git` checkouts by default; `npm run sync-locales` explicitly passes `{ allowGitRepo: true }`.)
- **Zero CJK in English Assets**: Keep all pure-English files (`plugin.json`, `rules/AGENTS.md`, `skills/handoff/SKILL.md`, `locales/en/*`, `prompts/*.md`, `prompts/presets/*.md`, `sidecars/handoff/locales/en.json`, and all `sidecars/handoff/ui/*` files) completely free of CJK characters (`\u4e00-\u9fff`).
- **100% Key Parity**: Every key in `sidecars/handoff/locales/en.json` and `sidecars/handoff/locales/zh.json` (and every `data-i18n*`, `t('...')`, or `monitor.cat.*` reference in `sidecars/handoff/ui/`) must exist with a non-empty string in both locale files.

## Modular Sidecar UI

- The Sidecar frontend lives under `sidecars/handoff/ui/` (`template.html`, `styles.css`, `state.js`, `settings.js`, `prompt.js`, `history.js`, `monitor.js`) and is assembled at request time by `renderSidecarHtml()` in `sidecars/handoff/handlers.mjs`.
- Keep UI text localized through `data-i18n*` attributes or `t(...)` lookups instead of hardcoding user-visible strings in HTML or JS.

## Running Tests Safely

Run the full test suite with:

```bash
npm test
```

- All tests isolate writes into temporary directories via `ANTIGRAVITY_GEMINI_DIR`, `CONTEXT_RELAY_DATA_DIR`, and `AUTO_HANDOFF_DATA_DIR`, so running `npm test` will never mutate your live `~/.gemini/context-relay/` config, state, chains, or digests.
- Static hygiene checks verify JSON validity, JS syntax (`node --check`), compiled Sidecar inline scripts (`vm.Script`), locale key parity, zero CJK in pure-English assets, and no machine-specific paths.
