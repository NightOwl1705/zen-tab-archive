// ==UserScript==
// @name           Zen Tab Archive
// @description    Arc-style auto-archiving for inactive tabs in Zen Browser, with a dedicated Archived Tabs section in Zen Library.
// @version        0.2.0
// @include        main
// ==/UserScript==

/*
 * Per-window bootstrapper & lifecycle orchestrator for Zen Tab Archive.
 *
 * All domain policy, shared persistence, URL bar hooks, browser/tab engine,
 * Zen Library section, Pending Review panel, and XUL menus live in dedicated
 * modules under `src/resources/zen-tab-archive/`.
 */

const BASE_RES = import.meta.url.startsWith("chrome://sine/")
  ? new URL("../resources/zen-tab-archive/", import.meta.url).href
  : "chrome://userchrome/content/zen-tab-archive/";

const { TabArchive } = ChromeUtils.importESModule(`${BASE_RES}TabArchive.sys.mjs`);
const { setupWindowUrlbar } = ChromeUtils.importESModule(`${BASE_RES}UrlbarArchive.sys.mjs`);
const { createTabEngine } = ChromeUtils.importESModule(`${BASE_RES}TabEngine.mjs`);
const { createPendingReviewPanel } = ChromeUtils.importESModule(
  `${BASE_RES}PendingReviewPanel.mjs`
);
const { createLibraryController } = ChromeUtils.importESModule(`${BASE_RES}LibrarySection.mjs`);
const { createWindowMenus } = ChromeUtils.importESModule(`${BASE_RES}WindowMenus.mjs`);

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
});

const RES = TabArchive.resourceURL;
const ZEN_ICONS = "chrome://browser/skin/zen-icons/";

const isPrivate = lazy.PrivateBrowsingUtils.isWindowPrivate(window);
const isUnsupportedWindow =
  isPrivate ||
  !!window.gZenVerticalTabsManager?.hidesTabsToolbar ||
  !!window.gZenLittleWindow ||
  document.documentElement.hasAttribute("popup-window") ||
  document.documentElement.hasAttribute("zen-little-window") ||
  !window.toolbar?.visible;

const windowCleanups = [];
let tornDown = false;
let windowApi = null;
let urlbarRefreshHook = null;

let teardownOptions = { windowClosing: false };

function onCleanup(fn, { onWindowClose = false } = {}) {
  if (tornDown) {
    if (!teardownOptions.windowClosing || onWindowClose) {
      try {
        fn(teardownOptions);
      } catch {}
    }
    return;
  }
  windowCleanups.push({ fn, onWindowClose });
}

function onWindowUnload(event) {
  // Ignore beforeunload/unload from subdocuments (iframes, extension popups,
  // in-process about: pages) that capture through the top chrome window.
  if (event?.target && event.target !== document) {
    return;
  }
  teardown({ windowClosing: true });
}

function onModUnload() {
  teardown({ windowClosing: Boolean(window.closed || window._zenClosingWindow) });
}

function teardown({ windowClosing = false } = {}) {
  if (tornDown) {
    return;
  }
  tornDown = true;
  teardownOptions = { windowClosing };
  window.removeEventListener("beforeunload", onWindowUnload, { capture: true });
  window.removeEventListener("unload", onWindowUnload);
  // Skip window-local DOM/CSS/menu teardown when the window itself is closing;
  // Gecko destroys the document in bulk and skipping avoids needless reflows
  // or side effects (like mutating Zen Library's active tab pref).
  for (const { fn, onWindowClose } of [...windowCleanups].reverse()) {
    if (windowClosing && !onWindowClose) {
      continue;
    }
    try {
      fn(teardownOptions);
    } catch {}
  }
  windowCleanups.length = 0;
  TabArchive.unregisterWindow(window, { deactivateIfEmpty: true });
  if (window.gZenTabArchive === windowApi) {
    delete window.gZenTabArchive;
  }
}

function step(name, fn) {
  try {
    const result = fn();
    result?.catch?.(e => console.error(`Zen Tab Archive: ${name} failed`, e));
  } catch (e) {
    console.error(`Zen Tab Archive: ${name} failed`, e);
  }
}

function loadStyles() {
  const uri = Services.io.newURI(`${RES}zen-tab-archive.css`);
  // nsIDOMWindowUtils has no isSheetRegistered(); remove any existing sheet
  // first so hot-reloading in Sine never throws NS_ERROR_ILLEGAL_VALUE.
  try {
    window.windowUtils.removeSheet(uri, window.windowUtils.AUTHOR_SHEET);
  } catch {}
  window.windowUtils.loadSheet(uri, window.windowUtils.AUTHOR_SHEET);
  onCleanup(() => {
    try {
      window.windowUtils.removeSheet(uri, window.windowUtils.AUTHOR_SHEET);
    } catch {}
  });
}

function trackTabActivity(engine) {
  const PENDING_RELEVANT_ATTRS = new Set([
    "soundplaying",
    "pictureinpicture",
    "zen-workspace-id",
    "zen-essential",
    "zen-live-folder-item-id",
    "zen-glance-tab",
    "glance-id",
  ]);

  const touch = event => engine.touchTabActivity(event.target);
  const onTabStateChange = event => engine.clearTabPendingTracking(event.target);
  const onPendingStructureChange = () => {
    if (TabArchive.shouldAskBeforeArchive()) {
      engine.schedulePendingBucketRefresh();
    }
  };
  const onTabAttrModified = event => {
    if (!TabArchive.shouldAskBeforeArchive()) {
      return;
    }
    const changed = event.detail?.changed;
    if (Array.isArray(changed) && changed.some(attr => PENDING_RELEVANT_ATTRS.has(attr))) {
      engine.schedulePendingBucketRefresh();
    }
  };

  const tc = gBrowser.tabContainer;
  tc?.addEventListener("TabSelect", touch);
  tc?.addEventListener("TabClose", onTabStateChange);
  tc?.addEventListener("TabPinned", onTabStateChange);
  tc?.addEventListener("TabUnpinned", onTabStateChange);
  tc?.addEventListener("TabMove", onPendingStructureChange);
  tc?.addEventListener("TabGrouped", onPendingStructureChange);
  tc?.addEventListener("TabUngrouped", onPendingStructureChange);
  tc?.addEventListener("TabAttrModified", onTabAttrModified);
  window.addEventListener("TabAddedToEssentials", onPendingStructureChange);
  window.addEventListener("TabRemovedFromEssentials", onPendingStructureChange);
  window.addEventListener("ZenSplitViewTabsSplit", onPendingStructureChange);
  window.addEventListener("ZenTabRemovedFromSplit", onPendingStructureChange);
  window.addEventListener("ZenViewSplitter:SplitViewActivated", onPendingStructureChange);
  window.addEventListener("ZenViewSplitter:SplitViewDeactivated", onPendingStructureChange);

  onCleanup(() => {
    tc?.removeEventListener("TabSelect", touch);
    tc?.removeEventListener("TabClose", onTabStateChange);
    tc?.removeEventListener("TabPinned", onTabStateChange);
    tc?.removeEventListener("TabUnpinned", onTabStateChange);
    tc?.removeEventListener("TabMove", onPendingStructureChange);
    tc?.removeEventListener("TabGrouped", onPendingStructureChange);
    tc?.removeEventListener("TabUngrouped", onPendingStructureChange);
    tc?.removeEventListener("TabAttrModified", onTabAttrModified);
    window.removeEventListener("TabAddedToEssentials", onPendingStructureChange);
    window.removeEventListener("TabRemovedFromEssentials", onPendingStructureChange);
    window.removeEventListener("ZenSplitViewTabsSplit", onPendingStructureChange);
    window.removeEventListener("ZenTabRemovedFromSplit", onPendingStructureChange);
    window.removeEventListener("ZenViewSplitter:SplitViewActivated", onPendingStructureChange);
    window.removeEventListener("ZenViewSplitter:SplitViewDeactivated", onPendingStructureChange);
  });
}

async function setupUrlbarSearchMode() {
  const handle = await setupWindowUrlbar({
    window,
    document,
    store: TabArchive,
    // Keep dynamic import in the window global so UrlbarShared resolves to this window's realm.
    loadUrlbarShared: () => import("chrome://browser/content/urlbar/UrlbarShared.mjs"),
    onCleanup,
    isTornDown: () => tornDown,
  });
  if (!handle || tornDown) {
    return;
  }
  urlbarRefreshHook = handle.refresh;
  onCleanup(() => {
    if (urlbarRefreshHook === handle.refresh) {
      urlbarRefreshHook = null;
    }
  });
}

if (!isUnsupportedWindow) {
  // Tear down any previous instance in this window first so toggling/reloading
  // the mod in Sine never leaves duplicate menus, listeners, or wrappers behind.
  try {
    window.gZenTabArchive?.teardown?.();
  } catch {}

  const engine = createTabEngine({
    window,
    document,
    store: TabArchive,
    isPrivate,
    onCleanup,
    isTornDown: () => tornDown,
    zenIcons: ZEN_ICONS,
  });

  const library = createLibraryController({
    window,
    document,
    store: TabArchive,
    engine,
    onCleanup,
    isTornDown: () => tornDown,
    loadZenLibrary: async () => {
      try {
        return ChromeUtils.importESModule("moz-src:///zen/library/ZenLibrary.mjs", {
          global: "current",
        }).ZenLibrary;
      } catch {
        try {
          return (await import("moz-src:///zen/library/ZenLibrary.mjs")).ZenLibrary;
        } catch {
          return null;
        }
      }
    },
    loadLibraryModules: async () => {
      try {
        const [{ html, repeat }, { ZenLibrarySearchSection, PAGE_SIZE, MS_PER_DAY, whenFilterGroup }] =
          await Promise.all([
            import("chrome://global/content/vendor/lit.all.mjs"),
            import("moz-src:///zen/library/sections/ZenLibrarySearchSection.mjs"),
          ]);
        return { html, repeat, ZenLibrarySearchSection, PAGE_SIZE, MS_PER_DAY, whenFilterGroup };
      } catch (e) {
        console.warn("Zen Tab Archive: this Zen build has no Library to extend", e);
        return null;
      }
    },
  });

  const menus = createWindowMenus({
    window,
    document,
    store: TabArchive,
    engine,
    showArchivedTabs: () => library.showArchivedTabs(),
    openArchivedForSpace: wsId => library.openArchivedForSpace(wsId),
    onCleanup,
  });

  const setupPendingReviewPanel = () => {
    const controller = createPendingReviewPanel({
      document,
      window,
      store: TabArchive,
      engine,
    });
    if (controller) {
      engine.bindPendingPanel(controller);
    }
  };

  async function init() {
    if (tornDown) {
      return;
    }
    // Re-register L10nFileSource and UrlbarProvider immediately if TabArchive was
    // previously deactivated (e.g. Sine disable/re-enable or closing last normal window).
    TabArchive.ensureActive();
    // Mark as optional so missing translations in non-en-US app locales fall back
    // per-key to en-US without rejecting the browser's primary locale bundle.
    document.l10n?.addResourceIds([{ path: "zen-tab-archive.ftl", optional: true }]);
    onCleanup(() => {
      try {
        document.l10n?.removeResourceIds?.(["zen-tab-archive.ftl"]);
      } catch {}
    });

    step("styles", loadStyles);
    step("activity tracking", () => trackTabActivity(engine));
    step("pending review panel", setupPendingReviewPanel);
    step("library", () => library.setup());
    step("urlbar search mode", setupUrlbarSearchMode);
    step("keys", menus.setupCommandsAndKeys);
    step("menu bar", menus.setupMenubar);
    step("tab context menu", menus.setupTabContextMenu);
    step("workspace context menu", menus.setupWorkspaceContextMenu);

    await TabArchive.load().catch(() =>
      engine.toast("zen-tab-archive-toast-load-failed", { timeout: 4000 })
    );
    await Promise.all([
      SessionStore.promiseAllWindowsRestored,
      window.gZenWorkspaces?.promiseInitialized,
    ]).catch(console.error);

    if (tornDown || window.closed) {
      return;
    }

    const currentSpaces = engine.spaces();
    if (currentSpaces.length) {
      TabArchive.pruneWorkspaceSettings(currentSpaces.map(space => space.uuid)).catch(
        console.error
      );
    }

    TabArchive.registerWindow(window, {
      scanAndArchive: opts => engine.scanAndArchive(opts),
      restoreEntries: (entries, opts) => engine.restoreEntries(entries, opts),
      refreshPendingBucket: opts => engine.refreshPendingBucket(opts),
      getProtectedSyncIds: opts => engine.getProtectedSyncIds(opts),
      getSyncedTabStates: opts => engine.getSyncedTabStates(opts),
      applySyncedTabState: updates => engine.applySyncedTabState(updates),
      findSyncedOwner: syncId => engine.findSyncedOwner(syncId),
      onUrlbarSuggestionsChanged: () => urlbarRefreshHook?.(),
    });
    TabArchive.startupDone();
    if (TabArchive.isAutoArchiveEnabled() && TabArchive.shouldAskBeforeArchive()) {
      // Stay calm on startup: pre-existing pending tabs don't light up the new-item dot.
      engine.refreshPendingBucket({ notifyNew: false, markAllSeen: true });
    }
  }

  // Exposed for Browser Console debugging, scripting, and clean hot-reload teardown.
  windowApi = {
    archiveTabs: (...args) => engine.archiveTabs(...args),
    archiveSelectedTabs: () => engine.archiveSelectedTabs(),
    archiveAllUnpinnedInSpace: wsId => engine.archiveAllUnpinnedInSpace(wsId),
    reopenLastArchivedTab: () => engine.reopenLastArchivedTab(),
    showArchivedTabs: () => library.showArchivedTabs(),
    openArchivedForSpace: wsId => library.openArchivedForSpace(wsId),
    refreshPendingBucket: opts => engine.refreshPendingBucket(opts),
    openPendingReview: () => engine.openPendingReview(),
    showRestoreFailedToast: () =>
      engine.toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 }),
    sweepNow: (opts = { force: true }) => TabArchive.runAutoArchiveSweep(opts),
    teardown,
    store: TabArchive,
  };
  window.gZenTabArchive = windowApi;

  window.addUnloadListener?.(onModUnload);
  // Capture-phase beforeunload fires strictly before Sine's bubble-phase beforeunload
  // listener (which invokes addUnloadListener callbacks on normal window close).
  // Never use { once: true } here: subdocument beforeunload events also capture
  // through `window` and must not consume the listener before the real window closes.
  window.addEventListener("beforeunload", onWindowUnload, { capture: true });
  window.addEventListener("unload", onWindowUnload);

  if (gBrowserInit.delayedStartupFinished) {
    init();
  } else {
    const observer = subject => {
      if (subject !== window) {
        return;
      }
      Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
      init();
    };
    Services.obs.addObserver(observer, "browser-delayed-startup-finished");
    onCleanup(
      () => {
        try {
          Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
        } catch {}
      },
      { onWindowClose: true }
    );
  }
}
