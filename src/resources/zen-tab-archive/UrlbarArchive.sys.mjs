/* Zen Tab Archive: URL bar integration (system provider + window search mode).
 *
 * Isolates all Firefox/Zen URL bar hooks (`UrlbarProvider`, `UrlbarShared`,
 * `UrlbarTokenizer`, restrict keywords, one-off buttons, and SearchModeSwitcher)
 * behind two small entry points:
 *   - `registerUrlbarArchive(store, options)` (shared system global)
 *   - `setupWindowUrlbar(options)` (per-window realm)
 */

import {
  ARCHIVE_RESTRICT_TOKEN,
  ARCHIVE_RESULT_SOURCE,
  ARCHIVE_SEARCH_MODE_KEYWORDS,
  URLBAR_MAX_SEARCH_MODE_RESULTS,
  formatDurationShort,
  isSafeIcon,
  matchArchivedEntriesForUrlbar,
  parseUrlbarArchiveQuery,
} from "./ArchiveLogic.mjs";

const URLBAR_PROVIDER_NAME = "ZenTabArchiveUrlbarProvider";
const URLBAR_DYNAMIC_TYPE = "zen-tab-archive";

/**
 * Registers the Archived local search mode on a realm's `UrlbarShared` module
 * (must be called in both the shared system global and each browser window
 * realm because `chrome://` ES modules are instantiated per global).
 * Returns a cleanup function that safely restores `UrlbarShared`.
 *
 * @param {object} UrlbarShared
 * @param {() => boolean} isEnabled
 * @returns {() => void}
 */
export function patchUrlbarShared(UrlbarShared, isEnabled) {
  if (!UrlbarShared || UrlbarShared.__zenTabArchivePatched) {
    return () => {};
  }
  const origResultSource = UrlbarShared.RESULT_SOURCE;
  const origLocalModesDesc = Object.getOwnPropertyDescriptor(UrlbarShared, "LOCAL_SEARCH_MODES");
  if (!origResultSource || !origLocalModesDesc?.get) {
    return () => {};
  }

  const patchedResultSource = Object.freeze({
    ...origResultSource,
    ARCHIVED: ARCHIVE_RESULT_SOURCE,
  });
  UrlbarShared.RESULT_SOURCE = patchedResultSource;
  UrlbarShared._resultSourceNamesBySource = null;

  const patchedGetter = function () {
    const base = origLocalModesDesc.get.call(this);
    if (!isEnabled()) {
      return base;
    }
    return [
      ...base,
      {
        source: ARCHIVE_RESULT_SOURCE,
        restrict: ARCHIVE_RESTRICT_TOKEN,
        icon: "chrome://browser/skin/zen-icons/save.svg",
        pref: "shortcuts.tabs",
        telemetryLabel: "archived",
        // SearchModeSwitcher.#getSearchModeLabel only queries browser/browser.ftl,
        // so use a guaranteed built-in key as a crash-proof fallback; Zen's pill
        // uses `urlbar-search-mode-${sourceName}` (`urlbar-search-mode-archived`).
        uiLabel: "urlbar-searchmode-tabs4",
      },
    ];
  };
  Object.defineProperty(UrlbarShared, "LOCAL_SEARCH_MODES", {
    configurable: true,
    enumerable: origLocalModesDesc.enumerable ?? true,
    get: patchedGetter,
  });
  UrlbarShared.__zenTabArchivePatched = true;

  return () => {
    try {
      if (UrlbarShared.RESULT_SOURCE === patchedResultSource) {
        UrlbarShared.RESULT_SOURCE = origResultSource;
        UrlbarShared._resultSourceNamesBySource = null;
      }
      const currentDesc = Object.getOwnPropertyDescriptor(UrlbarShared, "LOCAL_SEARCH_MODES");
      if (currentDesc?.get === patchedGetter) {
        Object.defineProperty(UrlbarShared, "LOCAL_SEARCH_MODES", origLocalModesDesc);
      }
      delete UrlbarShared.__zenTabArchivePatched;
    } catch {}
  };
}

/**
 * Registers the shared `ZenTabArchiveUrlbarProvider` and tokenizer/restrict-keyword
 * hooks in the system global. Returns `{ unregister() }` or `null` if unavailable.
 *
 * @param {object} store
 * @param {{ getTopWindow?: () => Window|null }} [options]
 * @returns {{ unregister: () => void }|null}
 */
export function registerUrlbarArchive(store, { getTopWindow = () => null } = {}) {
  try {
    if (typeof ChromeUtils?.importESModule !== "function") {
      return null;
    }
    const { ProvidersManager } = ChromeUtils.importESModule(
      "moz-src:///browser/components/urlbar/UrlbarProvidersManager.sys.mjs"
    );
    const { UrlbarProvider } = ChromeUtils.importESModule(
      "moz-src:///browser/components/urlbar/UrlbarUtils.sys.mjs"
    );
    const { UrlbarShared } = ChromeUtils.importESModule(
      "chrome://browser/content/urlbar/UrlbarShared.mjs"
    );
    const { UrlbarResult } = ChromeUtils.importESModule(
      "chrome://browser/content/urlbar/UrlbarResult.mjs"
    );
    let UrlbarTokenizer = null;
    try {
      ({ UrlbarTokenizer } = ChromeUtils.importESModule(
        "moz-src:///browser/components/urlbar/UrlbarTokenizer.sys.mjs"
      ));
    } catch {}

    const manager = ProvidersManager?.getInstanceForSap?.("urlbar");
    if (!manager || !UrlbarProvider || !UrlbarShared || !UrlbarResult) {
      return null;
    }
    if (manager.getProvider?.(URLBAR_PROVIDER_NAME)) {
      return null;
    }

    const unpatchShared = patchUrlbarShared(UrlbarShared, () => store.shouldSuggestInUrlbar());

    // Hook UrlbarTokenizer so `@` dropdown & `@ar`/`@archive` autofill offer
    // `@archived` natively alongside @tabs, @bookmarks, @history, @actions, @spaces.
    // Return a shallow Map copy so UrlbarTokenizer's internal cache is never mutated.
    const cleanups = [unpatchShared];
    const sanitizePoisonedTokenizerMap = base => {
      if (!(base instanceof Map) || !base.has(ARCHIVE_RESTRICT_TOKEN)) {
        return;
      }
      // UrlbarTokenizer.loadL10nRestrictKeywords only queries browser.ftl &
      // zen-general.ftl, so it caches `"~" => [null]` when our LOCAL_SEARCH_MODES
      // entry is present. Purge any nullish entry so unloading never leaves
      // `[null]` to crash UrlbarProviderRestrictKeywordsAutofill.
      const val = base.get(ARCHIVE_RESTRICT_TOKEN);
      if (!Array.isArray(val) || val.some(kw => typeof kw !== "string" || !kw)) {
        base.delete(ARCHIVE_RESTRICT_TOKEN);
      }
    };
    let origGetKeywords = null;
    if (typeof UrlbarTokenizer?.getL10nRestrictKeywords === "function") {
      origGetKeywords = UrlbarTokenizer.getL10nRestrictKeywords;
      const wrappedGetKeywords = async function () {
        const base = await origGetKeywords.call(UrlbarTokenizer);
        if (!(base instanceof Map)) {
          return base;
        }
        sanitizePoisonedTokenizerMap(base);
        const copy = new Map(base);
        if (store.shouldSuggestInUrlbar()) {
          copy.set(ARCHIVE_RESTRICT_TOKEN, [...ARCHIVE_SEARCH_MODE_KEYWORDS]);
        } else {
          copy.delete(ARCHIVE_RESTRICT_TOKEN);
        }
        return copy;
      };
      UrlbarTokenizer.getL10nRestrictKeywords = wrappedGetKeywords;
      cleanups.push(() => {
        if (UrlbarTokenizer.getL10nRestrictKeywords === wrappedGetKeywords) {
          UrlbarTokenizer.getL10nRestrictKeywords = origGetKeywords;
        }
        Promise.resolve(origGetKeywords.call(UrlbarTokenizer))
          .then(sanitizePoisonedTokenizerMap)
          .catch(() => {});
      });
    }

    // Suppress `@Archived` in private windows where Zen Tab Archive is inactive.
    const restrictProvider = manager.getProvider?.("UrlbarProviderRestrictKeywords");
    if (typeof restrictProvider?.startQuery === "function") {
      const origStartQuery = restrictProvider.startQuery;
      const wrappedStartQuery = function (queryContext, addCallback, controller) {
        if (!queryContext?.isPrivate) {
          return origStartQuery.call(this, queryContext, addCallback, controller);
        }
        const filteredAdd = (prov, result) => {
          if (result?.payload?.keyword === ARCHIVE_RESTRICT_TOKEN) {
            return;
          }
          addCallback(prov, result);
        };
        return origStartQuery.call(this, queryContext, filteredAdd, controller);
      };
      restrictProvider.startQuery = wrappedStartQuery;
      cleanups.push(() => {
        if (restrictProvider.startQuery === wrappedStartQuery) {
          restrictProvider.startQuery = origStartQuery;
        }
      });
    }

    const autofillProvider = manager.getProvider?.("UrlbarProviderRestrictKeywordsAutofill");
    if (typeof autofillProvider?.isActive === "function") {
      const origIsActive = autofillProvider.isActive;
      const origStartQuery = autofillProvider.startQuery;
      const wrappedIsActive = async function (queryContext) {
        if (
          queryContext?.isPrivate &&
          origGetKeywords &&
          typeof queryContext.searchString === "string"
        ) {
          const trimmed = queryContext.searchString.trim().toLowerCase();
          const base = await origGetKeywords.call(UrlbarTokenizer);
          sanitizePoisonedTokenizerMap(base);
          const matchesBase =
            base instanceof Map &&
            [...base.values()]
              .flat()
              .some(
                kw =>
                  typeof kw === "string" &&
                  kw.length > 0 &&
                  `@${kw.toLowerCase()}`.startsWith(trimmed)
              );
          if (!matchesBase) {
            return false;
          }
        }
        return origIsActive.call(this, queryContext);
      };
      autofillProvider.isActive = wrappedIsActive;
      let wrappedAutofillStartQuery = null;
      if (typeof origStartQuery === "function") {
        wrappedAutofillStartQuery = function (queryContext, addCallback, controller) {
          if (!queryContext?.isPrivate) {
            return origStartQuery.call(this, queryContext, addCallback, controller);
          }
          const filteredAdd = (prov, result) => {
            if (result?.payload?.keyword === ARCHIVE_RESTRICT_TOKEN) {
              return;
            }
            addCallback(prov, result);
          };
          return origStartQuery.call(this, queryContext, filteredAdd, controller);
        };
        autofillProvider.startQuery = wrappedAutofillStartQuery;
      }
      cleanups.push(() => {
        if (autofillProvider.isActive === wrappedIsActive) {
          autofillProvider.isActive = origIsActive;
        }
        if (
          wrappedAutofillStartQuery &&
          autofillProvider.startQuery === wrappedAutofillStartQuery
        ) {
          autofillProvider.startQuery = origStartQuery;
        }
      });
    }

    class ZenTabArchiveUrlbarProvider extends UrlbarProvider {
      get name() {
        return URLBAR_PROVIDER_NAME;
      }

      get type() {
        return UrlbarShared.PROVIDER_TYPE.PROFILE;
      }

      getPriority() {
        return 0;
      }

      async isActive(queryContext) {
        if (queryContext.isPrivate || !store.shouldSuggestInUrlbar()) {
          return false;
        }
        const inSearchMode = queryContext.searchMode?.source === ARCHIVE_RESULT_SOURCE;
        if (inSearchMode) {
          queryContext.maxResults = Math.max(
            queryContext.maxResults || 0,
            URLBAR_MAX_SEARCH_MODE_RESULTS
          );
          return true;
        }
        if (queryContext.searchMode || queryContext.restrictSource) {
          return false;
        }
        return Boolean(parseUrlbarArchiveQuery(queryContext.searchString));
      }

      async startQuery(queryContext, addCallback, controller) {
        await store.load().catch(() => {});
        if (queryContext.canceled) {
          return;
        }
        const win = controller?.browserWindow ?? getTopWindow();
        if (!win || win.closed) {
          return;
        }
        const activeWorkspaceId = win.gZenWorkspaces?.activeWorkspace || "";
        const inSearchMode = queryContext.searchMode?.source === ARCHIVE_RESULT_SOURCE;
        if (inSearchMode) {
          queryContext.maxResults = Math.max(
            queryContext.maxResults || 0,
            URLBAR_MAX_SEARCH_MODE_RESULTS
          );
        }
        const { isPrefixed, tokens, entries } = matchArchivedEntriesForUrlbar(store.entries, {
          activeWorkspaceId,
          searchString: queryContext.searchString,
          inSearchMode,
        });
        if (!entries.length) {
          return;
        }

        const highlightTokens = tokens.map(t => ({ value: t, lowerCaseValue: t }));
        const now = Date.now();
        const maxLen = UrlbarShared.MAX_TEXT_LENGTH || 255;

        entries.forEach((entry, index) => {
          const title = (entry.title || entry.url || "").slice(0, maxLen);
          const displayUrl = (
            UrlbarShared.prepareUrlForDisplay?.(entry.url) ||
            entry.url ||
            ""
          ).slice(0, maxLen);
          const icon = isSafeIcon(entry.icon)
            ? entry.icon
            : UrlbarShared.getIconForUrl?.(entry.url) ||
              "chrome://global/skin/icons/defaultFavicon.svg";
          const badgeAge = formatDurationShort(Math.max(0, now - entry.archivedAt)) || "";

          const titleHighlights = highlightTokens.length
            ? UrlbarShared.getTokenMatches?.(
                highlightTokens,
                title,
                UrlbarShared.HIGHLIGHT.TYPED
              ) || []
            : [];
          const urlHighlights = highlightTokens.length
            ? UrlbarShared.getTokenMatches?.(
                highlightTokens,
                displayUrl,
                UrlbarShared.HIGHLIGHT.TYPED
              ) || []
            : [];

          // Local search modes drop `heuristic: true` results in UrlbarProvidersManager
          // unless they are autofill or ZEN_ACTIONS, so keep all entries non-heuristic.
          // Use OTHER_LOCAL for explicit `arc ` queries so disabling suggest.openpage
          // doesn't block them.
          const source = inSearchMode
            ? ARCHIVE_RESULT_SOURCE
            : isPrefixed
              ? (UrlbarShared.RESULT_SOURCE.OTHER_LOCAL ?? UrlbarShared.RESULT_SOURCE.TABS)
              : UrlbarShared.RESULT_SOURCE.TABS;
          const suggestedIndex = inSearchMode ? index : (isPrefixed ? 1 : 2) + index;

          addCallback(
            this,
            new UrlbarResult({
              type: UrlbarShared.RESULT_TYPE.DYNAMIC,
              source,
              heuristic: false,
              suggestedIndex,
              payload: {
                dynamicType: URLBAR_DYNAMIC_TYPE,
                archiveId: entry.id,
                input: entry.url,
                title,
                displayUrl,
                icon,
                badgeAge,
                titleHighlights,
                urlHighlights,
              },
            })
          );
        });
      }

      getViewTemplate() {
        return {
          attributes: {
            selectable: true,
          },
          children: [
            {
              name: "icon",
              tag: "img",
              classList: ["urlbarView-favicon"],
            },
            {
              name: "content",
              tag: "span",
              classList: ["zen-tab-archive-urlbar-content"],
              children: [
                {
                  name: "title",
                  tag: "span",
                  classList: ["urlbarView-title"],
                },
                {
                  name: "sep",
                  tag: "span",
                  classList: ["urlbarView-title-separator"],
                },
                {
                  name: "url",
                  tag: "span",
                  classList: ["urlbarView-url"],
                },
              ],
            },
            {
              name: "badge",
              tag: "span",
              classList: ["urlbarView-prettyName", "zen-tab-archive-urlbar-badge"],
              children: [
                {
                  name: "badgeIcon",
                  tag: "img",
                  attributes: {
                    src: "chrome://browser/skin/zen-icons/save.svg",
                  },
                },
                {
                  name: "badgeText",
                  tag: "span",
                },
              ],
            },
          ],
        };
      }

      getViewUpdate(result) {
        const { title, displayUrl, icon, badgeAge, titleHighlights, urlHighlights } =
          result.payload;
        const hideUrl = !displayUrl || displayUrl === title;
        return {
          icon: {
            attributes: {
              src: icon,
            },
          },
          title: {
            textContent: title,
            highlights: titleHighlights,
          },
          sep: {
            attributes: {
              hidden: hideUrl,
            },
          },
          url: {
            textContent: displayUrl,
            highlights: urlHighlights,
            attributes: {
              dir: "ltr",
              hidden: hideUrl,
            },
          },
          badgeText: {
            l10n: badgeAge
              ? { id: "zen-tab-archive-urlbar-badge-age", args: { age: badgeAge } }
              : { id: "zen-tab-archive-urlbar-badge" },
          },
        };
      }

      onEngagement(_queryContext, controller, details) {
        const archiveId = details?.result?.payload?.archiveId;
        if (!archiveId) {
          return;
        }
        const win = details?.element?.ownerGlobal ?? controller?.browserWindow ?? getTopWindow();
        const where = details?.event ? controller?.whereToOpen?.(details.event) : "current";
        const background = where === "tabshifted";
        if (!background) {
          win?.gBrowser?.selectedBrowser?.focus?.();
        }
        store.restore([archiveId], { window: win, select: !background }).catch(e => {
          console.error("Zen Tab Archive: urlbar restore failed", e);
          win?.gZenTabArchive?.showRestoreFailedToast?.();
        });
      }
    }

    const provider = new ZenTabArchiveUrlbarProvider();
    manager.registerProvider(provider);
    return {
      unregister() {
        try {
          manager?.unregisterProvider?.(provider);
          for (const cleanup of [...cleanups].reverse()) {
            try {
              cleanup();
            } catch {}
          }
        } catch {}
      },
    };
  } catch (e) {
    console.warn("Zen Tab Archive: URL bar suggestions unavailable in this build", e);
    return null;
  }
}

/**
 * Sets up the per-window URL bar search mode hooks (one-off button labels,
 * search mode placeholder/switcher title, and pref refresh).
 * `loadUrlbarShared` must be invoked from the browser window realm so
 * `chrome://browser/content/urlbar/UrlbarShared.mjs` resolves to that window's instance.
 *
 * @param {{
 *   window: Window,
 *   document: Document,
 *   store: object,
 *   loadUrlbarShared: () => Promise<{ UrlbarShared: object }>,
 *   onCleanup: (fn: () => void) => void,
 *   isTornDown: () => boolean,
 * }} options
 * @returns {Promise<{ refresh: () => void }|null>}
 */
export async function setupWindowUrlbar({
  window,
  document,
  store,
  loadUrlbarShared,
  onCleanup,
  isTornDown,
}) {
  try {
    const { UrlbarShared } = await loadUrlbarShared();
    if (isTornDown()) {
      return null;
    }
    onCleanup(patchUrlbarShared(UrlbarShared, () => store.shouldSuggestInUrlbar()));
    const urlbar = window.gURLBar;

    const patchOneOffButton = () => {
      const btn = document.getElementById("urlbar-engine-one-off-item-archived");
      if (btn) {
        document.l10n.setAttributes(btn, "zen-tab-archive-one-off");
      }
    };

    const oneOffs = urlbar?.view?.oneOffSearchButtons;
    if (typeof oneOffs?._rebuildEngineList === "function") {
      const origRebuild = oneOffs._rebuildEngineList;
      const wrappedRebuild = async function (...args) {
        const res = await origRebuild.apply(this, args);
        patchOneOffButton();
        return res;
      };
      oneOffs._rebuildEngineList = wrappedRebuild;
      onCleanup(() => {
        if (oneOffs._rebuildEngineList === wrappedRebuild) {
          oneOffs._rebuildEngineList = origRebuild;
        }
      });
    }
    oneOffs?.invalidateCache?.();
    patchOneOffButton();

    const view = urlbar?.view;
    if (typeof view?.on_SelectedOneOffButtonChanged === "function") {
      const origOneOffChanged = view.on_SelectedOneOffButtonChanged;
      const wrappedOneOffChanged = function (...args) {
        const res = origOneOffChanged.apply(this, args);
        if (this.oneOffSearchButtons?.selectedButton?.source === ARCHIVE_RESULT_SOURCE) {
          const action = this.selectedElement
            ?.closest?.(".urlbarView-row")
            ?.querySelector?.(".urlbarView-action");
          if (action) {
            document.l10n.setAttributes(action, "zen-tab-archive-urlbar-action-search");
          }
        }
        return res;
      };
      view.on_SelectedOneOffButtonChanged = wrappedOneOffChanged;
      onCleanup(() => {
        if (view.on_SelectedOneOffButtonChanged === wrappedOneOffChanged) {
          view.on_SelectedOneOffButtonChanged = origOneOffChanged;
        }
      });
    }

    const refresh = () => {
      if (!store.shouldSuggestInUrlbar()) {
        if (urlbar?.searchMode?.source === ARCHIVE_RESULT_SOURCE) {
          urlbar.searchMode = null;
        }
        document.getElementById("urlbar-engine-one-off-item-archived")?.remove();
      }
      oneOffs?.invalidateCache?.();
      patchOneOffButton();
    };

    const onSearchModeChanged = () => {
      if (urlbar?.searchMode?.source !== ARCHIVE_RESULT_SOURCE) {
        return;
      }
      // Overwrites the unset `messageIDs["archived"]` placeholder synchronously
      // in the same turn as UrlbarInputBase._updateSearchModeUI.
      if (urlbar.inputField) {
        document.l10n.setAttributes(urlbar.inputField, "zen-tab-archive-urlbar-placeholder");
      }
      const switcherTitle = urlbar.querySelector?.(".searchmode-switcher-title");
      if (switcherTitle) {
        document.l10n.setAttributes(switcherTitle, "urlbar-search-mode-archived");
      }
    };
    urlbar?.addEventListener("searchmodechanged", onSearchModeChanged);
    onCleanup(() => {
      urlbar?.removeEventListener("searchmodechanged", onSearchModeChanged);
      if (urlbar?.searchMode?.source === ARCHIVE_RESULT_SOURCE) {
        urlbar.searchMode = null;
      }
      document.getElementById("urlbar-engine-one-off-item-archived")?.remove();
      oneOffs?.invalidateCache?.();
    });

    const switcherPanelList = document.getElementById("searchmode-switcher-panel-list-urlbar");
    if (switcherPanelList) {
      const onSwitcherRebuild = () => {
        const item = switcherPanelList.querySelector(".search-button-archived");
        if (item) {
          document.l10n.setAttributes(item, "urlbar-search-mode-archived");
        }
      };
      switcherPanelList.addEventListener("rebuild", onSwitcherRebuild);
      onCleanup(() => switcherPanelList.removeEventListener("rebuild", onSwitcherRebuild));
    }

    return { refresh };
  } catch (e) {
    console.warn("Zen Tab Archive: could not register window URL bar search mode", e);
    return null;
  }
}
