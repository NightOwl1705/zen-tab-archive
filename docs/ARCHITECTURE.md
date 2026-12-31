# Zen Tab Archive Architecture

Technical reference for how Zen Tab Archive integrates with Zen Browser (Firefox/Gecko) via the [Sine](https://github.com/CosmoCreeper/Sine) mod loader.

## 1. Layered Design

| Layer | Files | Responsibility |
| --- | --- | --- |
| **1. Pure Core** | `src/resources/zen-tab-archive/ArchiveLogic.mjs` | Zero Mozilla/DOM globals. Duration parsing & `Intl` unit formatting, per-Space thresholds, URL/domain/internal-page exclusions, `compactEntryIcons()`, split-view atomicity, retention pruning, URL bar ranking (`WeakMap` host cache). |
| **2. Global Store & Providers** | `src/resources/zen-tab-archive/TabArchive.sys.mjs`, `src/resources/zen-tab-archive/UrlbarArchive.sys.mjs` | Process-wide singleton store (`zen-tab-archive.jsonlz4` + legacy migration), serialized write queue (`#queue`), `nsITimer` sweep scheduler, `L10nFileSource`, URL bar provider & dual-realm search-mode patching, multi-window coordination. |
| **3. Per-Window Bootstrap & Engine** | `src/JS/zen-tab-archive.uc.mjs`, `src/resources/zen-tab-archive/TabEngine.mjs` | Window lifecycle, activity tracking, `SessionStore` custom tab values (*Keep Open*, *Delay*, *Exclude*, *Pending Seen*), `TabStateFlusher`, save-before-close archive pipeline, restore & Split View reconstruction, pending bucket & toasts, synced-window adapter. |
| **4. UI Surfaces** | `src/resources/zen-tab-archive/LibrarySection.mjs`, `src/resources/zen-tab-archive/PendingReviewPanel.mjs`, `src/resources/zen-tab-archive/WindowMenus.mjs`, `src/resources/zen-tab-archive/zen-tab-archive.css` | Lit-based Zen Library section, XUL Pending Review panel, XUL commands/keysets/menus, and stylesheet. |

---

## 2. Sine Loader & Gecko Dual-Realm Model

### Entrypoint & Window Filtering
- `theme.json` registers `src/JS/zen-tab-archive.uc.mjs` for `chrome://browser/content/browser.xhtml` with `supportsUnload: true`.
- Sine loads `.uc.mjs` per browser window with a cache-busting query (`?v=<timestamp>`) inside the window's realm.
- `BASE_RES` resolves relative to `import.meta.url` under `chrome://sine/`, falling back to `chrome://userchrome/content/zen-tab-archive/` for `fx-autoconfig`.
- `isUnsupportedWindow` skips private windows, popup windows, Zen Little Windows, and windows without a visible tabs toolbar.

### Shared System Global vs Per-Window Global
In Gecko, a module's realm is determined by **how it is imported**, not its filename:

1. **Shared System Global** (`ChromeUtils.importESModule(url)` without `{ global: "current" }`):
   - `zen-tab-archive.uc.mjs` imports all six modules under `src/resources/zen-tab-archive/` into the Shared System Global.
   - `TabArchive` (`TabArchive.sys.mjs`) is naturally a single shared instance across all windows. Per-window state is isolated inside factory closures (`createTabEngine`, `createPendingReviewPanel`, `createLibraryController`, `createWindowMenus`).
   - **Rule (no bare DOM globals)**: `setTimeout`, `clearTimeout`, `MutationObserver`, `requestAnimationFrame`, `getComputedStyle`, `CSS.escape`, `customElements`, etc. do not exist on the Shared System Global. Resource modules always read them from `window` or injected `deps`.
   - **Hot-reload caveat**: Toggling the mod off/on in Sine cache-busts `zen-tab-archive.uc.mjs` and re-runs per-window factories, while keeping cached Shared System Global modules. Editing `.mjs`/`.sys.mjs` files under `src/resources/zen-tab-archive/` requires restarting Zen to pick up changes.

2. **Per-Window Global** (`import(url)` or `ChromeUtils.importESModule(url, { global: "current" })`):
   - Firefox `chrome://` ES modules like `UrlbarShared.mjs` are instantiated per global. Because `UrlbarProvider` runs in the Shared System Global while the URL bar UI runs in each window realm, `setupUrlbarSearchMode()` passes `loadUrlbarShared: () => import(...)` from the window realm so `patchUrlbarShared()` patches **both realms**.
   - `ZenLibrary.mjs`, `lit.all.mjs`, and `ZenLibrarySearchSection.mjs` are imported strictly in the window global so custom element inheritance matches the window's `HTMLElement` and `customElements`.

### Localization, CSS, and Dual-Mode Teardown
- **Fluent L10n**:
  - `TabArchive.#registerL10n()` registers a native `L10nFileSource` with an explicit `L10N_LOCALES` list and static `index` (zero startup directory scans, zero 404 fetches).
  - Each window attaches `{ path: "zen-tab-archive.ftl", optional: true }` so missing keys in non-`en-US` locales fall back per-key to `en-US` without breaking the browser's main bundle.
  - Duration units (`formatDurationShort`) and dates/ages use `Intl.NumberFormat(..., { style: "unit" })`, `Intl.DateTimeFormat`, and `Intl.RelativeTimeFormat` against `Services.locale.appLocaleAsBCP47`.
  - `preferences.json` remains English because Sine's `parsePref()` currently renders literal `label`/`placeholder`/`option.label` strings and does not support `l10n` attributes for mod preferences.
- **CSS Injection**: `loadStyles()` calls `windowUtils.removeSheet` (inside `try/catch`) before `loadSheet(..., AUTHOR_SHEET)` so Sine hot-reloads never throw `NS_ERROR_ILLEGAL_VALUE`. No CSS `:has(...)` selectors are used anywhere in `src/`.
- **Dual-Mode Teardown (`windowClosing: true` vs `false`)**:
  - Sine runs `addUnloadListener` callbacks on normal window close via a bubble-phase `beforeunload` listener.
  - The mod registers a capture-phase `beforeunload` listener (`onWindowUnload`) **without** `{ once: true }`, ignoring subdocument events (`if (event?.target && event.target !== document) return;`). That ensures real window closes run `teardown({ windowClosing: true })` ahead of Sine without misfiring on iframe or in-process `about:` navigations.
  - On `windowClosing: false` (Sine disable/reload), all DOM, CSS, menu, and URL bar patches are torn down cleanly. On `windowClosing: true`, window-local DOM cleanup is skipped (Gecko destroys the document in bulk), running only `{ onWindowClose: true }` cleanups and `TabArchive.unregisterWindow()`.

---

## 3. Storage, Archive Pipeline, & Restore

### Compressed `.jsonlz4` Store (`TabArchive.sys.mjs`)
- Archive entries and per-Space policies are stored at `<profile>/zen-tab-archive.jsonlz4` via `IOUtils.readJSON(..., { decompress: true })` and `IOUtils.writeJSON(..., { tmpPath, compress: true })`.
- **Crash-safe legacy migration**: If `.jsonlz4` is missing, `load()` reads legacy `zen-tab-archive.json`, sets `#pendingLegacyRemove = true`, writes `.jsonlz4` atomically, and deletes the legacy file only after the compressed save succeeds (retrying via `#dirty` / `AsyncShutdown` on disk error).
- **Favicon compaction**: `compactEntryIcons()` strips redundant inline `data:` / `page-icon:` favicons on `http(s)` entries (Library and URL bar use Firefox's `page-icon:` cache; `restoreOneEntry()` restores cached tab favicons asynchronously via `PlacesUtils.favicons.getFaviconForPage()` -> `gBrowser.setIcon()`).
- **Serialization & idle timer**: Disk mutations serialize through `#enqueue`. `runAutoArchiveSweep()` intentionally runs outside `#queue` (guarded by `#sweepPromise`) so `store.add()` inside a sweep cannot deadlock. When auto-archive is off, retention is `never`, and `!#dirty`, `#rescheduleTimer()` keeps the periodic timer stopped. `AsyncShutdown.profileBeforeChange` drains pending writes on quit.

### Per-Tab Persistent State (`SessionStore` Custom Tab Values)
Four custom tab values persist naturally across restarts via `SessionStore` (`sessionstore.jsonlz4`) and `ZenSessionManager` (`zen-sessions.jsonlz4`):
- `zen-tab-archive-excluded`: per-tab auto-archive exclusion (`"1"`).
- `zen-tab-archive-snooze-until`: explicit Delay deadline (`now + duration`).
- `zen-tab-archive-kept-at`: dynamic idle-timer reset timestamp set by **Keep Open**. `getEffectiveLastAccessed()` takes `Math.max(tab.lastAccessed, fallbackAccessTime, keptAt)` without mutating Firefox's native `tab.lastAccessed` (preserving `Ctrl+Tab` MRU order and Tab Unloader age) while dynamically adapting if the archive threshold changes.
- `zen-tab-archive-pending-seen`: stores the tab's `effectiveLastAccessed` timestamp when viewed in Pending Review (using `SessionStore` as primary truth, not a cache `WeakSet`). Any newer activity (`lastAccessed`/`keptAt` advance, tab duplication, etc.) automatically invalidates it, while `isTabStillTimeDue()` keeps it intact during brief non-activity suppressions (notification chimes, PiP, Space Lock, WebRTC).

`stripTransientExtData()` removes `zen-tab-archive-kept-at` and `zen-tab-archive-pending-seen` from `state.extData` on both archive and restore.

### Save-Before-Close Archive Pipeline (`TabEngine.mjs`)
1. **Manual `beforeunload` check**: Runs `runBeforeUnloadForTabs` on the tab's live-content owning browser before touching storage.
2. **Content-process flush**: Calls `TabStateFlusher.flush(browser)` in parallel so scroll position, form state, and navigation history are up to date in `SessionStore`.
3. **Serialize & scrub (`entryFromTab`)**:
   - Clears live-only Zen identifiers (`zenSyncId`, `zenPinnedId`, `_zenIsActiveTab`, `zenLiveFolderItemId`, `splitViewId`, split `groupId`) and transient `extData`.
   - `isBlankOrInternalUrl()` excludes blank tabs and browser-internal pages (`about:*` except `about:reader?`, `chrome:*`, `resource:*`) from auto-archive while still allowing manual archive.
   - Glance parent tabs (`glance-id`) appear in the tab context menu as `disabled = true` instead of hidden.
   - Essential tabs (`zen-essential`) are archived with `copy: true` (leaving the Essential tab open).
   - Lazy/empty-history tabs synthesize a fallback entry with `triggeringPrincipal_base64` via `E10SUtils.serializePrincipal`.
4. **Persist before close**: Attaches split-view metadata (`attachSplitGroupMetadata()`) and awaits `store.add(entries)`. If disk write fails, tabs stay open.
5. **Post-save re-validation**: Auto-archive tabs are re-checked via `canCloseNow()`; any tab that became active/protected mid-flight is kept open and its entry rolled back via `store.remove()`.
6. **Close**: Closes remaining tabs with `{ skipPermitUnload: true, skipSessionStore: true, closeWindowWithLastTab: false }`.

### Restore & Split View Reconstruction
- `restoreOneEntry()` creates unloaded tab shells (`skipLoad: true, skipRoute: true`) while temporarily overriding `gZenWorkspaces.getContextIdIfNeeded` inside `try/finally` to preserve the archived container (`userContextId`), moves the tab to its target Space, applies `SessionStore.setTabState(tab, state)`, restores `_zenPinnedInitialState`, and calls `checkPinsExistence()` for cross-Space pinned restores.
- `restoreEntries()` wraps creation in `library.keepOpenWhile()` when requested, then groups restored tabs by `splitGroupId` (`groupRestoredSplitTabs`) and rebuilds valid split views via `gZenViewSplitter.splitTabs()` (2..`MAX_TABS`, matching pin state and Space).

---

## 4. Multi-Window Sync (`ZenWindowSync`)

In Zen's synced windows, each window holds its own `<tab>` with a shared `tab.id`, while only one window owns the live docShell (`tab._zenContentsVisible === true`). `ZenWindowSync` does not synchronize `lastAccessed` or `SessionStore` custom tab values.

The mod coordinates across Full Sync, `zen.window-sync.sync-only-pinned-tabs = true`, and Unsynced/Off modes:
1. **Unpinned state aggregation & propagation**: Active only under Full Sync (`isSyncedUnpinnedWindow`). `getSyncedTabState()` aggregates `protectedSyncIds` (including `selectedBrowsers`, `undiscardable`, `zenModeActive`, WebRTC, audible/PiP, excluded), `lastAccessedBySyncId`, `snoozedUntilBySyncId`, `keptAtBySyncId`, and pending-only `seenPendingBySyncId`. `propagateSyncedTabState()` -> `applySyncedTabState()` syncs Keep, Delay, Exclude, Pending Seen, and TabSelect across windows, and `refreshPendingBucket()` mirrors `keptAtBySyncId` and valid `seenPendingBySyncId` into late-registered windows.
2. **Live owner resolution (`_zenContentsVisible`)**: `findSyncedOwner(forWindow, syncId, { pinned })` resolves pinned tabs even in pinned-only sync mode. Manual archiving runs `beforeunload`, `flush()`, and `entryFromTab()` on the live owner (re-validated after `await flush()` via `resolveLiveSyncedOwner()`). Auto-sweeps defer non-owner shells via `deferCandidatesOwnedByOtherWindow()`.
3. **Close sequencing**: Closes `ownerTabs` on the owning window, immediately closes local shells synchronously with `closeWindowWithLastTab: false` before `ZenWindowSync.on_TabClose` runs asynchronously, and yields a macrotask (`setTimeout(..., 0)`) between distinct owning windows so `ZenWindowSync.#eventHandlingContext.window` drains cleanly.

---

## 5. Zen UI Integrations

- **Zen Library (`LibrarySection.mjs`)**:
  - `ZenTabArchiveLibrarySection` extends `ZenLibrarySearchSection` and registers ahead of `"history"` in `library.zenLibrarySections`.
  - Uses `window.__zenTabArchiveLibraryBridge` so hot-reloading updates the active section cleanly.
  - Works around `ZenLibrary.constructor()` overwriting `zen.library.last-tab` on lazy-load via `zen.tab-archive.library-active`, `lastTabObserver`, and a capture-phase `command` listener for `Browser:ShowAllHistory` / `key_gotoHistory`.
  - **Space Library clone isolation**: Zen's Spaces tab (`ZenLibrarySpacesSection`) clones `.pinned-tabs-container-separator` with `zen-library-copy="true"` (without JS listeners). Both CSS and DOM queries exclude `[zen-library-copy]` and hide cloned `.zen-tab-archive-pending-button` nodes inside `zen-library`.
- **URL Bar (`UrlbarArchive.sys.mjs`)**:
  - Patches `UrlbarShared` in both Shared System Global and each window realm (`RESULT_SOURCE.ARCHIVED = 99`, `LOCAL_SEARCH_MODES`, search mode chip/one-off button).
  - Copies `UrlbarTokenizer.getL10nRestrictKeywords()` safely and sanitizes `"~" => [null]` entries via `sanitizePoisonedTokenizerMap()`.
  - Suppresses results in private windows and scopes suggestions strictly to the active Space (`heuristic: false`, `TYPE.DYNAMIC`, middle-click opens in background via `tabshifted`).

---

## 6. Testing & Upstream Contract Verification

All automated tests run directly in Node.js (zero external dependencies):
- `tools/archive.test.mjs`: Pure `ArchiveLogic.mjs` tests, cache-busted `TabArchive.sys.mjs` & `UrlbarArchive.sys.mjs` integration tests (`.jsonlz4` migration, retention, multi-window sync), plus BCP-47 locale folder ↔ `L10N_LOCALES` parity guard.
- `tools/tab-engine.test.mjs`, `tools/pending-panel.test.mjs`, `tools/library-section.test.mjs`: Dependency-injected adapter & mock DOM tests for `TabEngine`, `PendingReviewPanel`, and `LibrarySection`.
- `tools/check-zen-contracts.mjs`: Inspects upstream `omni.ja` and `browser/omni.ja` from a local Zen installation to verify the internal Zen/Firefox symbols the mod relies on still exist after Zen updates.
