# Contributing to Zen Tab Archive

Contributions are welcome: bug reports, fixes, and new translations especially.

## Local Development Setup

1. Clone this repository.
2. Copy or symlink the repository into your Zen profile's Sine mods folder:
   ```
   <zen-profile>/chrome/sine-mods/zen-tab-archive
   ```
   (Open your profile folder from `about:support` -> *Profile Directory*.)
3. Register the mod entry from `theme.json` in `<zen-profile>/chrome/sine-mods/mods.json` (or install it once via Sine, then sync/symlink your checkout over that folder).
4. Restart Zen Browser.

> **Hot-reload note:** Toggling the mod off and on in Sine reloads `src/JS/zen-tab-archive.uc.mjs`, but modules under `src/resources/zen-tab-archive/` live in Gecko's Shared System Global. After editing any `.mjs` or `.sys.mjs` file in `src/resources/zen-tab-archive/`, **restart Zen** so the updated module is loaded.

In Zen's Browser Console (`Ctrl+Shift+J` / `Cmd+Shift+J`), `window.gZenTabArchive` exposes debugging helpers including `sweepNow()`, `openPendingReview()`, `refreshPendingBucket()`, and `store`.

---

## Adding a Translation

Localization uses Firefox's native Fluent (`.ftl`) system. Dates, relative ages, and duration units (`1 hour`, `3 days`, `12h`, etc.) localize automatically via `Intl`. You only need to translate the UI strings.

1. Find the exact BCP-47 locale code Zen uses (e.g. `fr`, `de`, `es-ES`, `pt-BR`, `id`, `ja`, `ko`, `zh-CN`, `ru`).
2. Copy `src/resources/zen-tab-archive/locales/en-US/zen-tab-archive.ftl` to:
   ```
   src/resources/zen-tab-archive/locales/<locale>/zen-tab-archive.ftl
   ```
3. Translate the values while keeping:
   - All message IDs and attributes (`.label`, `.title`, `.placeholder`, `.aria-label`, `.tooltiptext`) unchanged.
   - All Fluent variables (`{ $tabCount }`, `{ $count }`, `{ $domain }`, `{ $duration }`, `{ $age }`) unchanged.
   - Plural selectors appropriate for your language (note: for languages whose CLDR plural rules have no `one` category, such as Indonesian or Japanese, use exact `[1]` and `*[other]` instead of `[one]`).
4. Add `"<locale>"` to `L10N_LOCALES` in `src/resources/zen-tab-archive/TabArchive.sys.mjs`.
5. Run `npm test`; the test suite validates your locale folder's BCP-47 format and checks 1:1 parity with `L10N_LOCALES`.

> **Note on Settings (`preferences.json`):** Sine's preference renderer currently only supports literal strings for mod `preferences.json` files, so settings labels remain in English for now.

---

## Coding Conventions & Guardrails

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the full design. Keep these invariants in mind when editing code:

- **Shared System Global hygiene**: Files in `src/resources/zen-tab-archive/*.mjs` run in Gecko's Shared System Global. Never call bare DOM globals (`setTimeout`, `clearTimeout`, `MutationObserver`, `requestAnimationFrame`, `getComputedStyle`, `CSS.escape`, `customElements`); always access them via `window` or injected `deps`.
- **No CSS `:has(...)`**: Avoid `:has(...)` selectors anywhere in `src/` to prevent layout/style regressions in Zen's sidebar and Library.
- **Keep pure logic in `ArchiveLogic.mjs`**: Domain rules that don't need browser APIs belong in `ArchiveLogic.mjs` so they stay directly unit-testable in Node.js.
- **Avoid hardcoded local paths**: Never commit machine-specific paths or profile IDs in `src/` or `tools/`.
- **Bump `updatedAt`**: When modifying mod code or assets, update `updatedAt` in `theme.json` to the current UTC ISO 8601 timestamp (`date -u +%Y-%m-%dT%H:%M:%SZ`).

---

## Running Tests & Checks

Requires Node.js (no third-party dependencies).

```bash
# Run all unit & integration tests
npm test

# Syntax-check all JS modules
for f in src/JS/*.mjs src/resources/zen-tab-archive/*.mjs tools/*.mjs; do node --check "$f" || exit 1; done

# Verify upstream Zen/Firefox internal contracts against a local Zen install
node tools/check-zen-contracts.mjs [path-to-zen-install-dir]
```

## Pull Requests

- Keep PRs focused on a single fix, feature, or locale.
- Add or update unit tests in `tools/` for logic, engine, or UI state changes.
- Verify behavior in a live Zen Browser instance (including Sine disable/re-enable if touching lifecycle or UI hooks).
- Target the `dev` branch for new changes unless instructed otherwise.
