// ==UserScript==
// @name           Zen Tab Archive
// @description    Arc-style auto-archiving for inactive tabs in Zen Browser, with a dedicated Archived tab in Zen Library.
// @version        0.2.0
// @include        main
// ==/UserScript==

/*
 * Automatically archives inactive unpinned tabs after a configurable duration
 * (default 12 hours, like Arc) and stores them with full SessionStore state
 * in <profile>/zen-tab-archive.json.
 *
 * View, search, filter by Space, and restore archived tabs in Zen Library >
 * Archived Tabs. Also supports manual archiving from the tab context menu or via
 * Alt+Shift+A (customizable in about:keyboard).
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
const {
  MIN_ARCHIVE_AFTER_MS,
  WORKSPACE_DURATION_PRESETS,
  formatDurationInput,
  formatDurationShort,
  getSplitGroupPeers,
  parseDuration,
  safeIconUrl,
} = ChromeUtils.importESModule(`${BASE_RES}ArchiveLogic.mjs`);

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  PrivateBrowsingUtils: "resource://gre/modules/PrivateBrowsingUtils.sys.mjs",
});

const RES = TabArchive.resourceURL;
const PREF = TabArchive.prefBranch;
const SECTION_ID = "archived";
const ZEN_ICONS = "chrome://browser/skin/zen-icons/";

const isPrivate = lazy.PrivateBrowsingUtils.isWindowPrivate(window);
const isUnsupportedWindow =
  isPrivate ||
  !!window.gZenVerticalTabsManager?.hidesTabsToolbar ||
  !!window.gZenLittleWindow ||
  document.documentElement.hasAttribute("popup-window") ||
  document.documentElement.hasAttribute("zen-little-window") ||
  !window.toolbar?.visible;

let librarySectionClassPromise = null;
let urlbarRefreshHook = null;

const windowCleanups = [];
let tornDown = false;
let windowApi = null;
let libraryBridge = null;

function onCleanup(fn) {
  if (tornDown) {
    try {
      fn();
    } catch {}
    return;
  }
  windowCleanups.push(fn);
}

function teardown() {
  if (tornDown) {
    return;
  }
  tornDown = true;
  window.removeEventListener("unload", teardown);
  window.removeUnloadListener?.(teardown);
  for (const cleanup of [...windowCleanups].reverse()) {
    try {
      cleanup();
    } catch {}
  }
  windowCleanups.length = 0;
  TabArchive.unregisterWindow(window, { deactivateIfEmpty: true });
  if (window.__zenTabArchiveLibraryBridge === libraryBridge) {
    delete window.__zenTabArchiveLibraryBridge;
  }
  if (window.gZenTabArchive === windowApi) {
    delete window.gZenTabArchive;
  }
}

const engine = createTabEngine({
  window,
  document,
  store: TabArchive,
  isPrivate,
  onCleanup,
  isTornDown: () => tornDown,
  zenIcons: ZEN_ICONS,
});

const {
  el,
  setMenuChecked,
  fmt,
  startOfDay,
  archivedDayTitle,
  relativeAgeText,
  hostOf,
  spaces,
  getPendingSpaceFilter,
  setPendingSpaceFilter,
  toast,
  saveFailed,
  canManualArchive,
  canExcludeTabFromAutoArchive,
  getTabUrlForExclusion,
  syncUrlDomainExclusionItems,
  isTabManuallyExcluded,
  setTabsExcluded,
  expandTabsWithSplitPeers,
  getLiveSplitGroupTabs,
  getTabAutoArchiveRemainingMs,
  getProtectedSyncIds,
  archiveTabs,
  archiveSelectedTabs,
  archiveAllUnpinnedInSpace,
  restoreEntries,
  getLastArchivedForActiveSpace,
  reopenLastArchivedTab,
  refreshPendingBucket,
  schedulePendingBucketRefresh,
  scanAndArchive,
} = engine;

async function ensureZenLibraryReady() {
  let Library = customElements.get("zen-library");
  if (!Library) {
    try {
      ({ ZenLibrary: Library } = ChromeUtils.importESModule(
        "moz-src:///zen/library/ZenLibrary.mjs",
        { global: "current" }
      ));
    } catch {
      try {
        ({ ZenLibrary: Library } = await import("moz-src:///zen/library/ZenLibrary.mjs"));
      } catch {
        return null;
      }
    }
  }
  if (!Library?.toggle || Library.isAvailable === false) {
    return null;
  }
  await customElements.whenDefined("zen-library");
  if (tornDown) {
    return null;
  }
  const library = Library.getInstance?.() || document.querySelector("zen-library");
  if (!library || tornDown) {
    return null;
  }
  await registerZenLibrarySection(library);
  if (!library.zenLibrarySections?.[SECTION_ID]) {
    return null;
  }
  return { Library, library };
}

async function openArchivedForSpace(workspaceId) {
  const ready = await ensureZenLibraryReady();
  if (!ready) {
    await showArchivedTabs();
    return;
  }
  const { Library, library } = ready;
  setPendingSpaceFilter(workspaceId || null);
  if (!Library.isLibraryOpen || library.activeTab !== SECTION_ID) {
    Library.toggle(SECTION_ID);
  }
  await library.updateComplete;
  const section = document.querySelector("zen-tab-archive-library-section");
  section?.applyPendingSpaceFilter?.();
}

async function showArchivedTabs() {
  setPendingSpaceFilter(null);
  const ready = await ensureZenLibraryReady();
  if (ready) {
    ready.Library.toggle(SECTION_ID);
    return;
  }
  const menu = document.getElementById("zen-tab-archive-history-menu");
  menu?.closest("menu#history-menu")?.openMenu?.(true);
}

// --- Commands, Keys & Menus --------------------------------------------------

function setupCommandsAndKeys() {
  document.getElementById("zen-tab-archive-commandset")?.remove();
  document.getElementById("zen-tab-archive-keyset")?.remove();
  const commands = el("commandset", { id: "zen-tab-archive-commandset" }, [
    el("command", { id: "cmd_zenTabArchive", oncommand: () => archiveSelectedTabs() }),
    el("command", { id: "cmd_zenTabArchiveUndo", oncommand: () => reopenLastArchivedTab() }),
    el("command", { id: "cmd_zenTabArchiveShow", oncommand: () => showArchivedTabs() }),
  ]);
  const keys = el("keyset", { id: "zen-tab-archive-keyset" }, [
    el("key", {
      id: "zen-tab-archive-key",
      key: "A",
      modifiers: "alt,shift",
      command: "cmd_zenTabArchive",
    }),
    el("key", {
      id: "zen-tab-archive-undo-key",
      command: "cmd_zenTabArchiveUndo",
    }),
    el("key", {
      id: "zen-tab-archive-show-key",
      command: "cmd_zenTabArchiveShow",
    }),
  ]);
  document.body.append(commands, keys);
  onCleanup(() => {
    commands.remove();
    keys.remove();
  });
}

function setupMenubar() {
  document.getElementById("zen-tab-archive-file-item")?.remove();
  document.getElementById("zen-tab-archive-history-menu")?.remove();

  const fileClose = document.getElementById("menu_close");
  if (fileClose) {
    const fileItem = el("menuitem", {
      id: "zen-tab-archive-file-item",
      "data-l10n-id": "zen-tab-archive-menubar-archive",
      key: "zen-tab-archive-key",
      command: "cmd_zenTabArchive",
    });
    fileClose.after(fileItem);
    onCleanup(() => fileItem.remove());
  }

  const historyPopup = document.getElementById("historyMenuPopup");
  if (!historyPopup) {
    return;
  }

  const popup = el("menupopup", { id: "zen-tab-archive-history-popup" });
  const menu = el(
    "menu",
    { id: "zen-tab-archive-history-menu", "data-l10n-id": "zen-tab-archive-menubar-list" },
    [popup]
  );

  const anchor = document.getElementById("menu_showAllHistory")?.nextElementSibling;
  if (anchor?.localName === "menuseparator") {
    anchor.after(menu);
  } else {
    historyPopup.append(menu);
  }
  onCleanup(() => menu.remove());

  const showItem = el("menuitem", {
    id: "zen-tab-archive-history-show",
    "data-l10n-id": "zen-tab-archive-menubar-show",
    key: "zen-tab-archive-show-key",
    command: "cmd_zenTabArchiveShow",
  });
  popup.append(showItem);

  popup.addEventListener("popupshowing", event => {
    if (event.target !== popup) {
      return;
    }
    popup.replaceChildren(showItem, el("menuseparator"));
    if (!TabArchive.entries.length) {
      popup.append(
        el("menuitem", { "data-l10n-id": "zen-tab-archive-menubar-empty", disabled: true })
      );
      return;
    }
    for (const entry of TabArchive.entries.slice(0, 25)) {
      const item = el("menuitem", {
        class: "menuitem-iconic",
        label: entry.title || entry.url,
        acceltext: relativeAgeText(entry.archivedAt),
        image: safeIconUrl(entry.icon, entry.url),
      });
      item.addEventListener("command", () => {
        engine.restoreEntryWithPeers(entry, { splitView: true, select: true });
      });
      popup.append(item);
    }
  });
}

function syncUndoArchiveMenuItem(item) {
  const batch = getLastArchivedForActiveSpace();
  item.disabled = !batch.length;
  document.l10n.setAttributes(item, "zen-tab-archive-context-undo", {
    tabCount: Math.max(1, batch.length),
  });
}

function setupTabContextMenu() {
  const contextMenu = document.getElementById("tabContextMenu");
  if (!contextMenu) {
    return;
  }

  document.getElementById("zen-tab-archive-context")?.remove();
  document.getElementById("zen-tab-archive-context-split")?.remove();
  document.getElementById("zen-tab-archive-context-exclude")?.remove();
  document.getElementById("zen-tab-archive-context-undo")?.remove();

  const item = el("menuitem", {
    id: "zen-tab-archive-context",
    "data-l10n-id": "zen-tab-archive-context-menu",
    "data-l10n-args": JSON.stringify({ tabCount: 1 }),
  });

  const splitItem = el("menuitem", {
    id: "zen-tab-archive-context-split",
    "data-l10n-id": "zen-tab-archive-context-split",
    "data-l10n-args": JSON.stringify({ tabCount: 2 }),
    hidden: true,
  });

  const excludeTabItem = el("menuitem", {
    id: "zen-tab-archive-context-exclude-tab",
    type: "checkbox",
    "data-l10n-id": "zen-tab-archive-exclude-tab",
    "data-l10n-args": JSON.stringify({ tabCount: 1 }),
  });
  const excludeUrlItem = el("menuitem", {
    id: "zen-tab-archive-context-exclude-url",
    type: "checkbox",
    "data-l10n-id": "zen-tab-archive-exclude-url",
  });
  const excludeDomainItem = el("menuitem", {
    id: "zen-tab-archive-context-exclude-domain",
    type: "checkbox",
    "data-l10n-id": "zen-tab-archive-exclude-domain",
    "data-l10n-args": JSON.stringify({ domain: "" }),
  });
  const excludePopup = el("menupopup", { id: "zen-tab-archive-context-exclude-popup" }, [
    excludeTabItem,
    excludeUrlItem,
    excludeDomainItem,
  ]);
  const excludeMenu = el(
    "menu",
    {
      id: "zen-tab-archive-context-exclude",
      "data-l10n-id": "zen-tab-archive-context-exclude",
      hidden: true,
    },
    [excludePopup]
  );

  const anchor = document.getElementById("context_unloadTab");
  if (anchor?.parentNode === contextMenu) {
    anchor.after(item, splitItem, excludeMenu);
  } else {
    contextMenu.append(item, splitItem, excludeMenu);
  }

  const undoItem = el("menuitem", {
    id: "zen-tab-archive-context-undo",
    "data-l10n-id": "zen-tab-archive-context-undo",
    "data-l10n-args": JSON.stringify({ tabCount: 1 }),
    key: "zen-tab-archive-undo-key",
    command: "cmd_zenTabArchiveUndo",
  });

  const undoAnchor = document.getElementById("context_undoCloseTab");
  if (undoAnchor?.parentNode === contextMenu) {
    undoAnchor.after(undoItem);
  } else {
    item.after(undoItem);
  }

  const contextTabs = () => {
    const tabs = window.TabContextMenu?.contextTabs ?? [
      window.TabContextMenu?.contextTab ?? gBrowser.selectedTab,
    ];
    return tabs.filter(canManualArchive);
  };

  let soonBadgeLabel = "Soon";
  let pendingBadgeLabel = "Pending";
  document.l10n
    ?.formatValues([
      "zen-tab-archive-context-badge-soon",
      "zen-tab-archive-context-badge-pending",
    ])
    .then(([soon, pending]) => {
      if (soon) {
        soonBadgeLabel = soon;
      }
      if (pending) {
        pendingBadgeLabel = pending;
      }
    })
    .catch(() => {});

  const BADGE_ICON_TIME = "chrome://browser/skin/zen-icons/selectable/time.svg";
  const BADGE_ICON_INBOX = "chrome://browser/skin/zen-icons/selectable/inbox.svg";

  const ensureBadgeNode = elNode => {
    if (!elNode.renderedOnce && typeof elNode.render === "function") {
      elNode.render();
    }
    let badge = elNode.querySelector(":scope > .zen-tab-archive-context-badge");
    if (!badge) {
      badge = el(
        "html:span",
        { class: "zen-tab-archive-context-badge", "aria-hidden": "true", hidden: true },
        [
          el("html:img", { class: "zen-tab-archive-context-badge-icon", src: BADGE_ICON_TIME }),
          el("html:span", { class: "zen-tab-archive-context-badge-label" }),
        ]
      );
      elNode.append(badge);
    }
    return badge;
  };

  const clearBadge = elNode => {
    const badge = elNode.querySelector(":scope > .zen-tab-archive-context-badge");
    if (badge) {
      badge.hidden = true;
    }
  };

  const applyBadge = (elNode, value, isPending) => {
    if (!value) {
      clearBadge(elNode);
      return;
    }
    const badge = ensureBadgeNode(elNode);
    const icon = badge.querySelector(".zen-tab-archive-context-badge-icon");
    const label = badge.querySelector(".zen-tab-archive-context-badge-label");
    if (icon) {
      icon.src = isPending ? BADGE_ICON_INBOX : BADGE_ICON_TIME;
    }
    if (label) {
      label.textContent = value;
    }
    badge.hidden = false;
  };

  const onPopupShowing = event => {
    if (event.target !== contextMenu) {
      return;
    }
    syncUndoArchiveMenuItem(undoItem);
    const tabs = contextTabs();
    const excludableTabs = expandTabsWithSplitPeers(tabs).filter(canExcludeTabFromAutoArchive);
    const singleTargetTab =
      tabs.length === 1 && canExcludeTabFromAutoArchive(tabs[0]) ? tabs[0] : null;
    excludeMenu.hidden = !excludableTabs.length;
    if (excludableTabs.length) {
      const allTabExcluded = excludableTabs.every(isTabManuallyExcluded);
      document.l10n.setAttributes(excludeTabItem, "zen-tab-archive-exclude-tab", {
        tabCount: excludableTabs.length,
      });
      setMenuChecked(excludeTabItem, allTabExcluded);
      if (singleTargetTab) {
        syncUrlDomainExclusionItems(
          getTabUrlForExclusion(singleTargetTab),
          excludeUrlItem,
          excludeDomainItem
        );
      } else {
        excludeUrlItem.hidden = true;
        excludeDomainItem.hidden = true;
      }
    }

    item.hidden = !tabs.length;
    if (!tabs.length) {
      clearBadge(item);
      splitItem.hidden = true;
      clearBadge(splitItem);
      return;
    }
    document.l10n.setAttributes(item, "zen-tab-archive-context-menu", {
      tabCount: tabs.length,
    });

    const splitTabs = tabs.length === 1 ? getLiveSplitGroupTabs(tabs[0]) : [];
    const showSplit = splitTabs.length >= 2;
    splitItem.hidden = !showSplit;

    const remaining = tabs.length === 1 ? getTabAutoArchiveRemainingMs(tabs[0]) : null;
    const isPendingConfirmation =
      remaining === 0 && TabArchive.shouldAskBeforeArchive();
    const badgeValue =
      remaining !== null
        ? formatDurationShort(remaining) ||
          (isPendingConfirmation ? pendingBadgeLabel : soonBadgeLabel)
        : null;

    if (showSplit) {
      document.l10n.setAttributes(splitItem, "zen-tab-archive-context-split", {
        tabCount: splitTabs.length,
      });
      clearBadge(item);
      applyBadge(splitItem, badgeValue, isPendingConfirmation);
      return;
    }

    clearBadge(splitItem);
    applyBadge(item, badgeValue, isPendingConfirmation);
  };

  contextMenu.addEventListener("popupshowing", onPopupShowing);

  item.addEventListener("command", () => {
    const tabs = contextTabs();
    if (tabs.length) {
      archiveTabs(tabs, { reason: "manual", showToast: true });
    }
  });

  splitItem.addEventListener("command", () => {
    const tabs = contextTabs();
    const splitTabs = tabs.length ? getLiveSplitGroupTabs(tabs[0]) : [];
    if (splitTabs.length >= 2) {
      archiveTabs(splitTabs, { reason: "manual", showToast: true });
    }
  });

  excludeTabItem.addEventListener("command", () => {
    setTabsExcluded(contextTabs(), undefined, { showFeedback: true });
  });

  excludeUrlItem.addEventListener("command", () => {
    const tabs = contextTabs().filter(canExcludeTabFromAutoArchive);
    if (tabs.length !== 1) {
      return;
    }
    const res = TabArchive.toggleExcludedUrl(getTabUrlForExclusion(tabs[0]));
    if (res.changed) {
      toast(
        res.excluded
          ? "zen-tab-archive-toast-url-excluded"
          : "zen-tab-archive-toast-url-unexcluded",
        { timeout: 3000 }
      );
    }
  });

  excludeDomainItem.addEventListener("command", () => {
    const tabs = contextTabs().filter(canExcludeTabFromAutoArchive);
    if (tabs.length !== 1) {
      return;
    }
    const res = TabArchive.toggleExcludedDomain(getTabUrlForExclusion(tabs[0]));
    if (res.changed && res.domain) {
      toast(
        res.excluded
          ? "zen-tab-archive-toast-domain-excluded"
          : "zen-tab-archive-toast-domain-unexcluded",
        { l10nArgs: { domain: res.domain }, timeout: 3000 }
      );
    }
  });

  onCleanup(() => {
    contextMenu.removeEventListener("popupshowing", onPopupShowing);
    item.remove();
    splitItem.remove();
    excludeMenu.remove();
    undoItem.remove();
  });

  // Also place Reopen Last Archived Tab right after Reopen Closed Tab on the
  // empty tabbar / sidebar context menu.
  const toolbarMenu = document.getElementById("toolbar-context-menu");
  const toolbarUndoAnchor = document.getElementById("toolbar-context-undoCloseTab");
  if (toolbarMenu && toolbarUndoAnchor?.parentNode === toolbarMenu) {
    document.getElementById("zen-tab-archive-toolbar-undo")?.remove();
    const toolbarUndoItem = el("menuitem", {
      id: "zen-tab-archive-toolbar-undo",
      contexttype: "tabbar",
      "data-l10n-id": "zen-tab-archive-context-undo",
      "data-l10n-args": JSON.stringify({ tabCount: 1 }),
      key: "zen-tab-archive-undo-key",
      command: "cmd_zenTabArchiveUndo",
    });
    toolbarUndoAnchor.after(toolbarUndoItem);

    const onToolbarShowing = event => {
      if (event.target !== toolbarMenu) {
        return;
      }
      toolbarUndoItem.hidden = toolbarUndoAnchor.hidden;
      if (!toolbarUndoItem.hidden) {
        syncUndoArchiveMenuItem(toolbarUndoItem);
      }
    };
    toolbarMenu.addEventListener("popupshowing", onToolbarShowing);
    onCleanup(() => {
      toolbarMenu.removeEventListener("popupshowing", onToolbarShowing);
      toolbarUndoItem.remove();
    });
  }
}

function setupWorkspaceContextMenu() {
  const workspaceMenu = document.getElementById("zenWorkspaceMoreActions");
  if (!workspaceMenu) {
    return;
  }

  document.getElementById("zen-tab-archive-workspace-menu")?.remove();

  const subpopup = el("menupopup", { id: "zen-tab-archive-workspace-popup" });
  const menu = el(
    "menu",
    {
      id: "zen-tab-archive-workspace-menu",
      "data-l10n-id": "zen-tab-archive-workspace-menu",
    },
    [subpopup]
  );

  const anchor =
    document.getElementById("context_zenUnloadAllOtherWorkspace") ||
    document.getElementById("context_zenUnloadWorkspace");
  if (anchor?.parentNode === workspaceMenu) {
    anchor.after(menu);
  } else {
    workspaceMenu.append(menu);
  }

  let contextWorkspaceId = "";

  const onWorkspaceMenuShowing = event => {
    if (event.target !== workspaceMenu) {
      return;
    }
    let target = null;
    try {
      target = (
        event.target.anchorNode ||
        workspaceMenu.triggerNode ||
        event.explicitOriginalTarget
      )?.closest?.("[zen-workspace-id]");
    } catch {}
    contextWorkspaceId =
      target?.getAttribute("zen-workspace-id") || window.gZenWorkspaces?.activeWorkspace || "";
    menu.hidden = !contextWorkspaceId;
  };

  workspaceMenu.addEventListener("popupshowing", onWorkspaceMenuShowing);

  onCleanup(() => {
    workspaceMenu.removeEventListener("popupshowing", onWorkspaceMenuShowing);
    menu.remove();
  });

  const promptCustomDuration = async wsId => {
    const current = TabArchive.getWorkspaceSetting(wsId);
    const [title, message] = await document.l10n.formatValues([
      "zen-tab-archive-workspace-custom-title",
      "zen-tab-archive-workspace-custom-prompt",
    ]);
    const input = {
      value:
        current.mode === "custom"
          ? current.archiveAfter
          : formatDurationInput(TabArchive.getThresholdMs()) || "12h",
    };
    const ok = Services.prompt.prompt(
      window,
      title || "Custom Auto-Archive Duration",
      message || "Archive inactive tabs in this Space after (e.g. 30m, 12h, 2d, 1w):",
      input,
      null,
      {}
    );
    if (!ok) {
      return;
    }
    const raw = (input.value ?? "").trim();
    const parsed = parseDuration(raw);
    if (typeof parsed !== "number" || parsed < MIN_ARCHIVE_AFTER_MS) {
      toast("zen-tab-archive-toast-invalid-duration", { timeout: 4000 });
      return;
    }
    await TabArchive.setWorkspaceSetting(wsId, { mode: "custom", archiveAfter: raw }).catch(
      saveFailed
    );
  };

  subpopup.addEventListener("popupshowing", event => {
    if (event.target !== subpopup) {
      return;
    }
    const wsId = contextWorkspaceId || window.gZenWorkspaces?.activeWorkspace || "";
    if (!wsId) {
      return;
    }
    const setting = TabArchive.getWorkspaceSetting(wsId);
    const globalEnabled = TabArchive.isAutoArchiveEnabled();
    const globalDuration = formatDurationShort(TabArchive.getThresholdMs()) || "12h";
    const activeCustom =
      setting.mode === "custom" ? (setting.archiveAfter || "").trim().toLowerCase() : "";
    const isCustomNonPreset =
      setting.mode === "custom" && !WORKSPACE_DURATION_PRESETS.includes(activeCustom);

    const nodes = [];

    const defaultItem = el("menuitem", {
      type: "radio",
      name: "zen-tab-archive-ws-policy",
      checked: setting.mode === "default",
      disabled: !globalEnabled,
      "data-l10n-id": globalEnabled
        ? "zen-tab-archive-workspace-default"
        : "zen-tab-archive-workspace-default-off",
      "data-l10n-args": globalEnabled ? JSON.stringify({ duration: globalDuration }) : undefined,
      oncommand: () =>
        TabArchive.setWorkspaceSetting(wsId, { mode: "default" }).catch(saveFailed),
    });
    nodes.push(defaultItem);

    const disabledItem = el("menuitem", {
      type: "radio",
      name: "zen-tab-archive-ws-policy",
      checked: setting.mode === "disabled",
      disabled: !globalEnabled,
      "data-l10n-id": "zen-tab-archive-workspace-disabled",
      oncommand: () =>
        TabArchive.setWorkspaceSetting(wsId, { mode: "disabled" }).catch(saveFailed),
    });
    nodes.push(disabledItem, el("menuseparator"));

    for (const preset of WORKSPACE_DURATION_PRESETS) {
      nodes.push(
        el("menuitem", {
          type: "radio",
          name: "zen-tab-archive-ws-policy",
          checked: setting.mode === "custom" && activeCustom === preset,
          disabled: !globalEnabled,
          label: preset,
          oncommand: () =>
            TabArchive.setWorkspaceSetting(wsId, { mode: "custom", archiveAfter: preset }).catch(
              saveFailed
            ),
        })
      );
    }

    nodes.push(
      el("menuitem", {
        type: "radio",
        name: "zen-tab-archive-ws-policy",
        checked: isCustomNonPreset,
        disabled: !globalEnabled,
        "data-l10n-id": isCustomNonPreset
          ? "zen-tab-archive-workspace-custom-active"
          : "zen-tab-archive-workspace-custom",
        "data-l10n-args": isCustomNonPreset
          ? JSON.stringify({ duration: setting.archiveAfter })
          : undefined,
        oncommand: () => promptCustomDuration(wsId),
      })
    );

    nodes.push(
      el("menuseparator"),
      el("menuitem", {
        class: "sine-cmi-icon",
        "data-l10n-id": "zen-tab-archive-workspace-sweep",
        oncommand: async () => {
          const count = await TabArchive.runAutoArchiveSweep({ force: true, workspaceId: wsId });
          if (!count) {
            toast("zen-tab-archive-toast-none-inactive", { timeout: 3000 });
          }
        },
      }),
      el("menuitem", {
        class: "sine-cmi-icon",
        "data-l10n-id": "zen-tab-archive-workspace-archive-all",
        oncommand: () => archiveAllUnpinnedInSpace(wsId),
      }),
      el("menuitem", {
        class: "sine-cmi-icon",
        "data-l10n-id": "zen-tab-archive-workspace-show",
        oncommand: () => openArchivedForSpace(wsId),
      })
    );

    subpopup.replaceChildren(...nodes);
  });
}

// --- Zen Library Section -----------------------------------------------------

async function loadZenLibrarySectionClass() {
  let html, repeat, ZenLibrarySearchSection;
  try {
    ({ html, repeat } = await import("chrome://global/content/vendor/lit.all.mjs"));
    ({ ZenLibrarySearchSection } = await import(
      "moz-src:///zen/library/sections/ZenLibrarySearchSection.mjs"
    ));
  } catch (e) {
    console.warn("Zen Tab Archive: this Zen build has no Library to extend", e);
    return null;
  }

  const bridge = () => window.__zenTabArchiveLibraryBridge || libraryBridge;
  const groupKeyOf = ts => {
    const d = bridge().startOfDay(ts);
    return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
  };

  class ZenTabArchiveLibrarySection extends ZenLibrarySearchSection {
    static id = SECTION_ID;
    static label = "zen-tab-archive-library-title";

    static render(library) {
      return html`
        <zen-tab-archive-library-section
          class="zen-library-section"
          data-section=${SECTION_ID}
          .library=${library}
        ></zen-tab-archive-library-section>
      `;
    }

    static get tabMenu() {
      const items = [
        {
          l10nId: "zen-tab-archive-library-sweep-now",
          command: async () => {
            const count = await TabArchive.runAutoArchiveSweep({ force: true });
            if (!count) {
              bridge().toast("zen-tab-archive-toast-none-inactive", { timeout: 3000 });
            }
          },
        },
      ];
      const section = document.querySelector("zen-tab-archive-library-section");
      const isShowing = section?.hasAttribute("showing") ?? false;
      const filtered = isShowing && (section?.hasActiveFilters?.() ?? false);
      const targetEntries = filtered ? section.getVisibleEntries() : TabArchive.entries;

      if (targetEntries.length) {
        items.push({
          l10nId: filtered
            ? "zen-tab-archive-library-restore-matching"
            : "zen-tab-archive-library-restore-all",
          separatorBefore: true,
          command: async () => {
            const ids = targetEntries.map(entry => entry.id);
            await TabArchive.restore(ids, {
              window,
              select: false,
              keepLibraryOpen: true,
            }).catch(e => {
              console.error("Zen Tab Archive: bulk restore failed", e);
              bridge().toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 });
            });
          },
        });
        items.push({
          l10nId: filtered
            ? "zen-tab-archive-library-clear-matching"
            : "zen-tab-archive-library-clear-all",
          command: async () => {
            const ids = targetEntries.map(entry => entry.id);
            const removed = await (filtered ? TabArchive.remove(ids) : TabArchive.clear()).catch(
              () => {
                bridge().saveFailed();
                return [];
              }
            );
            if (!removed.length) {
              return;
            }
            bridge().toast("zen-tab-archive-toast-cleared", {
              l10nArgs: { tabCount: removed.length },
              timeout: 5000,
              button: {
                id: "zen-tab-archive-toast-undo-clear",
                labelId: "zen-tab-archive-toast-undo",
                command: () => TabArchive.add(removed),
              },
            });
          },
        });
      }
      return items;
    }

    #observer = {
      observe: () => {
        if (
          this.library?.activeTab === SECTION_ID &&
          customElements.get("zen-library")?.isLibraryOpen
        ) {
          this.requestUpdate();
        }
      },
    };
    #pageSize = 100;
    #visibleLimit = 100;
    #lastFilterSignature = "";
    #menu = null;
    #menuEntry = null;
    #menuRow = null;
    #pendingMenuReopen = null;

    connectedCallback() {
      super.connectedCallback();
      Services.obs.addObserver(this.#observer, TabArchive.changedTopic);
    }

    disconnectedCallback() {
      super.disconnectedCallback();
      Services.obs.removeObserver(this.#observer, TabArchive.changedTopic);
      this.#pendingMenuReopen = null;
      this.#menu?.hidePopup?.();
      this.#menu?.remove();
      this.#menu = null;
      this.#menuEntry = null;
      this.#menuRow = null;
    }

    #markActiveAndRefresh() {
      Services.prefs.setBoolPref(PREF + "library-active", true);
      this.#visibleLimit = this.#pageSize;
      this.requestUpdate();
    }

    firstUpdated(changedProperties) {
      super.firstUpdated?.(changedProperties);
      this.applyPendingSpaceFilter();
    }

    onShown() {
      super.onShown?.();
      this.applyPendingSpaceFilter();
      this.#markActiveAndRefresh();
    }

    onLibraryOpened() {
      super.onLibraryOpened?.();
      this.applyPendingSpaceFilter();
      this.#markActiveAndRefresh();
    }

    onLibraryClosing() {
      super.onLibraryClosing?.();
    }

    onHidden() {
      super.onHidden?.();
      Services.prefs.clearUserPref(PREF + "library-active");
    }

    onListScrolledToEnd() {
      const total = this.getVisibleEntries().length;
      if (this.#visibleLimit < total) {
        this.#visibleLimit += this.#pageSize;
        this.requestUpdate();
      }
    }

    get searchPlaceholderL10nId() {
      return "zen-tab-archive-library-search";
    }

    get filterTitleL10nId() {
      return "zen-tab-archive-library-filter-title";
    }

    get filterGroups() {
      const groups = [];
      const list = bridge().spaces();
      if (list.length > 1) {
        groups.push({
          id: "space",
          titleL10nId: "zen-tab-archive-library-filter-space",
          options: list.map(space => ({
            id: space.uuid,
            label: `${space.icon && !space.icon.includes("/") ? `${space.icon} ` : ""}${space.name}`,
          })),
        });
      }
      groups.push({
        id: "reason",
        titleL10nId: "zen-tab-archive-library-filter-reason",
        exclusive: true,
        options: [
          { id: "auto", l10nId: "zen-tab-archive-library-filter-auto" },
          { id: "manual", l10nId: "zen-tab-archive-library-filter-manual" },
        ],
      });
      return groups;
    }

    #pruneStaleSpaceFilters(list = bridge().spaces()) {
      const validIds = list.length > 1 ? new Set(list.map(space => space.uuid)) : null;
      let changed = false;
      for (const key of [...this.activeFilters]) {
        if (key.startsWith("space:")) {
          const wsId = key.slice(6);
          if (!validIds || !validIds.has(wsId)) {
            this.activeFilters.delete(key);
            changed = true;
          }
        }
      }
      return changed;
    }

    applyPendingSpaceFilter() {
      const wsId = bridge().getPendingSpaceFilter();
      if (!wsId) {
        return;
      }
      bridge().setPendingSpaceFilter(null);
      this.filterBySpace(wsId);
    }

    filterBySpace(workspaceId) {
      if (!workspaceId) {
        return;
      }
      const list = bridge().spaces();
      for (const key of [...this.activeFilters]) {
        if (key.startsWith("space:")) {
          this.activeFilters.delete(key);
        }
      }
      if (list.length > 1 && list.some(space => space.uuid === workspaceId)) {
        this.activeFilters.add(`space:${workspaceId}`);
      }
      this.requestUpdate();
    }

    hasActiveFilters() {
      this.#pruneStaleSpaceFilters();
      return Boolean(this.searchQuery?.trim()) || this.activeFilters.size > 0;
    }

    getVisibleEntries() {
      return this.#entries(bridge().spaces());
    }

    #entries(list) {
      this.#pruneStaleSpaceFilters(list);
      const query = (this.searchQuery ?? "").trim().toLowerCase();
      const spaceFilter = list
        .filter(space => this.isFilterActive("space", space.uuid))
        .map(space => space.uuid);
      const reasonFilter = ["auto", "manual"].filter(r => this.isFilterActive("reason", r));

      return TabArchive.entries.filter(entry => {
        if (query && !`${entry.title ?? ""} ${entry.url}`.toLowerCase().includes(query)) {
          return false;
        }
        if (spaceFilter.length && !spaceFilter.includes(entry.workspaceId)) {
          return false;
        }
        if (reasonFilter.length && !reasonFilter.includes(entry.reason || "auto")) {
          return false;
        }
        return true;
      });
    }

    // --- Row Actions ---------------------------------------------------------

    #restore(
      entry,
      {
        background = false,
        currentSpace = false,
        targetWorkspaceId = null,
        removeEntry = undefined,
        splitView = false,
      } = {}
    ) {
      const resolvedWorkspace =
        targetWorkspaceId ||
        (currentSpace ? window.gZenWorkspaces?.activeWorkspace || null : null);
      const select = background ? false : TabArchive.shouldSelectOnRestore();
      const ids = splitView
        ? getSplitGroupPeers(TabArchive.entries, entry).map(peer => peer.id)
        : [entry.id];
      TabArchive.restore(ids, {
        window,
        targetWorkspaceId: resolvedWorkspace,
        select,
        selectedId: entry.id,
        keepLibraryOpen: background || !select,
        removeEntry,
        restoreSplitViews: splitView,
      }).catch(e => {
        console.error("Zen Tab Archive: restore failed", e);
        bridge().toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 });
      });
    }

    async #remove(entry) {
      const [removed] = await TabArchive.remove([entry.id]).catch(() => {
        bridge().saveFailed();
        return [];
      });
      if (!removed) {
        return;
      }
      bridge().toast("zen-tab-archive-toast-removed", {
        timeout: 4000,
        button: {
          id: "zen-tab-archive-toast-undo-remove",
          labelId: "zen-tab-archive-toast-undo",
          command: () => TabArchive.add([removed]),
        },
      });
    }

    #copy(entry) {
      Cc["@mozilla.org/widget/clipboardhelper;1"]
        .getService(Ci.nsIClipboardHelper)
        .copyString(entry.url);
    }

    // --- Context Menu --------------------------------------------------------

    #buildMenu() {
      const spacePopup = el("menupopup", { class: "zen-tab-archive-space-menu" });
      const excludePopup = el("menupopup", { class: "zen-tab-archive-exclude-menu" }, [
        el("menuitem", {
          "data-action": "exclude-url",
          type: "checkbox",
          "data-l10n-id": "zen-tab-archive-exclude-url",
        }),
        el("menuitem", {
          "data-action": "exclude-domain",
          type: "checkbox",
          "data-l10n-id": "zen-tab-archive-exclude-domain",
          "data-l10n-args": JSON.stringify({ domain: "" }),
        }),
      ]);
      const menu = el("menupopup", { class: "zen-tab-archive-row-menu" }, [
        el("menuitem", {
          "data-action": "restore-split",
          "data-l10n-id": "zen-tab-archive-row-menu-restore-split",
          "data-l10n-args": JSON.stringify({ tabCount: 2 }),
        }),
        el("menuitem", {
          "data-action": "restore",
          "data-l10n-id": "zen-tab-archive-row-menu-restore",
        }),
        el("menuitem", {
          "data-action": "background",
          "data-l10n-id": "zen-tab-archive-row-menu-restore-background",
        }),
        el("menuitem", {
          "data-action": "current-space",
          "data-l10n-id": "zen-tab-archive-row-menu-restore-current-space",
        }),
        el(
          "menu",
          {
            "data-action": "restore-to-space",
            "data-l10n-id": "zen-tab-archive-row-menu-restore-to-space",
          },
          [spacePopup]
        ),
        el("menuitem", {
          "data-action": "restore-alt-clear",
          "data-l10n-id": "zen-tab-archive-row-menu-restore-keep",
        }),
        el("menuseparator"),
        el("menuitem", {
          "data-action": "copy",
          "data-l10n-id": "zen-tab-archive-row-menu-copy",
        }),
        el(
          "menu",
          {
            "data-action": "exclude-menu",
            "data-l10n-id": "zen-tab-archive-context-exclude",
          },
          [excludePopup]
        ),
        el("menuseparator"),
        el("menuitem", {
          "data-action": "remove",
          "data-l10n-id": "zen-tab-archive-row-menu-remove",
        }),
      ]);

      menu.addEventListener("command", event => {
        const entry = this.#menuEntry;
        if (!entry) {
          return;
        }
        const spaceTarget = event.target.dataset.spaceId;
        if (spaceTarget) {
          this.#restore(entry, { targetWorkspaceId: spaceTarget });
          return;
        }
        switch (event.target.dataset.action) {
          case "restore-split":
            this.#restore(entry, { splitView: true });
            break;
          case "restore":
            this.#restore(entry);
            break;
          case "background":
            this.#restore(entry, { background: true });
            break;
          case "current-space":
            this.#restore(entry, { currentSpace: true });
            break;
          case "restore-alt-clear":
            this.#restore(entry, { removeEntry: !TabArchive.shouldRemoveOnRestore() });
            break;
          case "copy":
            this.#copy(entry);
            break;
          case "exclude-url": {
            const res = TabArchive.toggleExcludedUrl(entry.url);
            if (res.changed) {
              bridge().toast(
                res.excluded
                  ? "zen-tab-archive-toast-url-excluded"
                  : "zen-tab-archive-toast-url-unexcluded",
                { timeout: 3000 }
              );
            }
            break;
          }
          case "exclude-domain": {
            const res = TabArchive.toggleExcludedDomain(entry.url);
            if (res.changed && res.domain) {
              bridge().toast(
                res.excluded
                  ? "zen-tab-archive-toast-domain-excluded"
                  : "zen-tab-archive-toast-domain-unexcluded",
                { l10nArgs: { domain: res.domain }, timeout: 3000 }
              );
            }
            break;
          }
          case "remove":
            this.#remove(entry);
            break;
        }
      });

      menu.addEventListener("popuphidden", event => {
        if (event.target !== menu) {
          return;
        }
        this.#menuRow?.removeAttribute("menu-open");
        this.#menuRow = null;
        this.#menuEntry = null;
        const reopen = this.#pendingMenuReopen;
        this.#pendingMenuReopen = null;
        reopen?.();
      });

      document.getElementById("mainPopupSet").appendChild(menu);
      return menu;
    }

    #openMenu(entry, row, event) {
      this.#menu ??= this.#buildMenu();
      if (this.#menu.state === "open" || this.#menu.state === "showing") {
        this.#pendingMenuReopen = () => this.#openMenu(entry, row, event);
        this.#menu.hidePopup();
        return;
      }
      this.#menuRow?.removeAttribute("menu-open");
      this.#menuEntry = entry;
      this.#menuRow = row;
      row.setAttribute("menu-open", "true");

      const splitPeers = getSplitGroupPeers(TabArchive.entries, entry);
      const splitItem = this.#menu.querySelector('[data-action="restore-split"]');
      if (splitItem) {
        splitItem.hidden = splitPeers.length < 2;
        if (!splitItem.hidden) {
          document.l10n.setAttributes(splitItem, "zen-tab-archive-row-menu-restore-split", {
            tabCount: splitPeers.length,
          });
        }
      }

      const activeSpace = window.gZenWorkspaces?.activeWorkspace || "";
      const currentSpaceItem = this.#menu.querySelector('[data-action="current-space"]');
      if (currentSpaceItem) {
        currentSpaceItem.hidden = !activeSpace || !entry.workspaceId || entry.workspaceId === activeSpace;
      }

      const spaceMenu = this.#menu.querySelector('[data-action="restore-to-space"]');
      const spacePopup = spaceMenu?.querySelector("menupopup");
      const allSpaces = bridge().spaces();
      if (spaceMenu && spacePopup) {
        spaceMenu.hidden = allSpaces.length < 2;
        if (!spaceMenu.hidden) {
          spacePopup.replaceChildren(
            ...allSpaces.map(space => {
              const icon = space.icon && !space.icon.includes("/") ? `${space.icon} ` : "";
              return bridge().el("menuitem", {
                label: `${icon}${space.name}`,
                "data-space-id": space.uuid,
              });
            })
          );
        }
      }

      const altClearItem = this.#menu.querySelector('[data-action="restore-alt-clear"]');
      if (altClearItem) {
        document.l10n.setAttributes(
          altClearItem,
          TabArchive.shouldRemoveOnRestore()
            ? "zen-tab-archive-row-menu-restore-keep"
            : "zen-tab-archive-row-menu-restore-remove"
        );
      }

      const excludeMenu = this.#menu.querySelector('[data-action="exclude-menu"]');
      if (excludeMenu) {
        const { urlState, domainState } = bridge().syncUrlDomainExclusionItems(
          entry.url,
          excludeMenu.querySelector('[data-action="exclude-url"]'),
          excludeMenu.querySelector('[data-action="exclude-domain"]')
        );
        excludeMenu.hidden = !urlState.url && !domainState.domain;
      }

      if (event.screenX || event.screenY) {
        this.#menu.openPopupAtScreen(event.screenX, event.screenY, true, event);
      } else {
        this.#menu.openPopup(row, { position: "after_start" });
      }
    }

    #onDragStart(event, entry) {
      const { dataTransfer } = event;
      dataTransfer.setData("text/x-moz-url", `${entry.url}\n${entry.title || entry.url}`);
      dataTransfer.setData("text/uri-list", entry.url);
      dataTransfer.setData("text/plain", entry.url);
      dataTransfer.effectAllowed = "copyLink";
    }

    // --- Rendering -----------------------------------------------------------

    #rowAction(name, icon, run) {
      return html`
        <toolbarbutton
          class="toolbarbutton-1"
          data-l10n-id=${`zen-tab-archive-row-${name}`}
          @click=${event => {
            event.stopPropagation();
            run(event.currentTarget);
          }}
          @auxclick=${event => {
            event.stopPropagation();
          }}
        >
          <img class="toolbarbutton-icon" src=${`${ZEN_ICONS}${icon}.svg`} alt="" />
        </toolbarbutton>
      `;
    }

    #renderEntry(entry, space, splitCount = 0) {
      const spaceIcon = space?.icon && !space.icon.includes("/") ? `${space.icon} ` : "";
      const sep = html`<span class="zen-tab-archive-sep">·</span>`;
      return html`
        <div
          class="zen-library-row zen-tab-archive-row"
          draggable="true"
          tabindex="0"
          role="button"
          aria-label=${entry.title || entry.url}
          title=${entry.title || entry.url}
          @click=${event =>
            this.#restore(entry, {
              background:
                typeof event.getModifierState === "function"
                  ? event.getModifierState("Accel")
                  : event.ctrlKey || event.metaKey,
            })}
          @keydown=${event => {
            if (event.target !== event.currentTarget) {
              return;
            }
            if (event.key === "Enter" || event.key === " ") {
              event.preventDefault();
              this.#restore(entry, { background: event.altKey || event.ctrlKey || event.metaKey });
            } else if (event.key === "Delete" || event.key === "Backspace") {
              event.preventDefault();
              this.#remove(entry);
            }
          }}
          @auxclick=${event => {
            if (event.button === 1) {
              event.preventDefault();
              this.#restore(entry, { background: true });
            }
          }}
          @dragstart=${event => this.#onDragStart(event, entry)}
          @contextmenu=${event => {
            event.preventDefault();
            this.#openMenu(entry, event.currentTarget, event);
          }}
        >
          <div class="zen-tab-archive-row-icon">
            <img
              class="zen-library-row-icon"
              src=${safeIconUrl(entry.icon, entry.url)}
              decoding="async"
              alt=""
              @error=${event => {
                const fallback = `${ZEN_ICONS}selectable/globe.svg`;
                if (event.target.src !== fallback) {
                  event.target.src = fallback;
                }
              }}
            />
            ${entry.pinned ? html`<span class="zen-tab-archive-row-pin"></span>` : ""}
          </div>
          <div class="zen-library-row-text">
            <span class="zen-library-row-title">${entry.title || entry.url}</span>
            <span class="zen-library-row-subtitle">
              <span class="zen-tab-archive-when">${fmt.time.format(entry.archivedAt)}</span>${sep}
              <span class="zen-tab-archive-host">${hostOf(entry.url)}</span>
              <span class="zen-tab-archive-age">${relativeAgeText(entry.archivedAt)}</span>
              ${
                splitCount >= 2
                  ? html`${sep}<span
                      class="zen-tab-archive-split"
                      data-l10n-id="zen-tab-archive-library-split-badge"
                      data-l10n-args=${JSON.stringify({ count: splitCount })}
                    ></span>`
                  : ""
              }
              ${space ? html`${sep}<span class="zen-tab-archive-space">${spaceIcon}${space.name}</span>` : ""}
            </span>
          </div>
          <div class="zen-library-row-actions">
            ${this.#rowAction("remove", "trash", () => this.#remove(entry))}
            ${this.#rowAction("restore", "u-turn-to-left", () => this.#restore(entry))}
          </div>
        </div>
      `;
    }

    #renderEmpty() {
      return html`
        <div
          class="zen-library-empty"
          data-l10n-id=${
            TabArchive.entries.length
              ? "zen-tab-archive-library-no-results"
              : "zen-tab-archive-library-empty"
          }
        ></div>
      `;
    }

    renderItems() {
      const list = bridge().spaces();
      const byId = new Map(list.map(space => [space.uuid, space]));
      const filterSignature = `${(this.searchQuery ?? "").trim().toLowerCase()}|${[...this.activeFilters].sort().join(",")}`;
      if (filterSignature !== this.#lastFilterSignature) {
        this.#lastFilterSignature = filterSignature;
        this.#visibleLimit = this.#pageSize;
      }
      const allEntries = this.#entries(list);
      if (!allEntries.length) {
        return this.#renderEmpty();
      }
      const entries = allEntries.slice(0, this.#visibleLimit);
      const splitCounts = new Map();
      for (const entry of TabArchive.entries) {
        if (entry.splitGroupId) {
          splitCounts.set(entry.splitGroupId, (splitCounts.get(entry.splitGroupId) || 0) + 1);
        }
      }
      const groups = new Map();
      for (const entry of entries) {
        const key = groupKeyOf(entry.archivedAt);
        if (!groups.has(key)) {
          groups.set(key, {
            title: archivedDayTitle(entry.archivedAt),
            entries: [],
          });
        }
        groups.get(key).entries.push(entry);
      }
      return repeat(
        [...groups],
        ([key]) => key,
        ([, group]) => html`
          <div class="zen-library-group">
            <h3>${group.title}</h3>
            ${repeat(
              group.entries,
              entry => entry.id,
              entry =>
                this.#renderEntry(
                  entry,
                  byId.size > 1 && byId.get(entry.workspaceId),
                  entry.splitGroupId ? splitCounts.get(entry.splitGroupId) || 0 : 0
                )
            )}
          </div>
        `
      );
    }
  }

  if (tornDown) {
    return null;
  }
  if (!customElements.get("zen-tab-archive-library-section")) {
    customElements.define("zen-tab-archive-library-section", ZenTabArchiveLibrarySection);
  }
  return customElements.get("zen-tab-archive-library-section") || ZenTabArchiveLibrarySection;
}

function removeZenLibrarySection() {
  const Library = customElements.get("zen-library");
  const library = document.querySelector("zen-library");
  if (!library?.zenLibrarySections?.[SECTION_ID]) {
    return;
  }
  // ZenLibrary keeps visited section IDs in private `#mounted` until closed;
  // close first so removing SECTION_ID never crashes Lit's render() loop.
  if (Library?.isLibraryOpen) {
    try {
      Library.close?.();
    } catch {}
  }
  const next = { ...library.zenLibrarySections };
  delete next[SECTION_ID];
  library.zenLibrarySections = next;
  if (library.activeTab === SECTION_ID) {
    try {
      Services.prefs.clearUserPref(PREF + "library-active");
    } catch {}
    library.activeTab = Object.keys(next)[0] || "history";
  }
  library.requestUpdate?.();
}

async function registerZenLibrarySection(library) {
  if (tornDown || !library?.zenLibrarySections) {
    return false;
  }
  if (library.zenLibrarySections[SECTION_ID]) {
    return true;
  }
  if (!librarySectionClassPromise) {
    librarySectionClassPromise = loadZenLibrarySectionClass();
  }
  const SectionClass = await librarySectionClassPromise;
  if (!SectionClass || tornDown || !library.isConnected || !library.zenLibrarySections) {
    return false;
  }
  if (library.zenLibrarySections[SECTION_ID]) {
    return true;
  }
  const sections = {};
  for (const [id, Section] of Object.entries(library.zenLibrarySections)) {
    if (id === "history") {
      sections[SECTION_ID] = SectionClass;
    }
    sections[id] = Section;
  }
  sections[SECTION_ID] ??= SectionClass;
  library.zenLibrarySections = sections;

  const lastTab = Services.prefs.getStringPref("zen.library.last-tab", "");
  const hidden = Services.prefs
    .getStringPref("zen.library.hidden-tabs", "")
    .split(",")
    .map(id => id.trim())
    .filter(Boolean);
  if (
    !hidden.includes(SECTION_ID) &&
    (lastTab === SECTION_ID ||
      (lastTab === "history" && Services.prefs.getBoolPref(PREF + "library-active", false)))
  ) {
    library.activeTab = SECTION_ID;
  }
  library.requestUpdate();
  return true;
}

async function setupLibrarySection() {
  onCleanup(() => {
    librarySectionClassPromise = null;
    removeZenLibrarySection();
  });

  await customElements.whenDefined("zen-library");
  if (tornDown) {
    return;
  }
  const library = document.querySelector("zen-library");
  if (library) {
    await registerZenLibrarySection(library);
    return;
  }
  const observer = new MutationObserver(() => {
    const found = document.querySelector("zen-library");
    if (found) {
      observer.disconnect();
      registerZenLibrarySection(found).catch(console.error);
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true });
  onCleanup(() => observer.disconnect());
}

// --- Bootstrapping -----------------------------------------------------------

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

function setupPendingReviewPanel() {
  const controller = createPendingReviewPanel({
    document,
    window,
    store: TabArchive,
    engine,
  });
  if (!controller) {
    return;
  }
  engine.bindPendingPanel(controller);
}

function trackTabActivity() {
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
      schedulePendingBucketRefresh();
    }
  };
  const onTabAttrModified = event => {
    if (!TabArchive.shouldAskBeforeArchive()) {
      return;
    }
    const changed = event.detail?.changed;
    if (Array.isArray(changed) && changed.some(attr => PENDING_RELEVANT_ATTRS.has(attr))) {
      schedulePendingBucketRefresh();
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

function step(name, fn) {
  try {
    const result = fn();
    result?.catch?.(e => console.error(`Zen Tab Archive: ${name} failed`, e));
  } catch (e) {
    console.error(`Zen Tab Archive: ${name} failed`, e);
  }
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

async function init() {
  if (tornDown) {
    return;
  }
  // Mark as optional so missing translations in non-en-US app locales fall back
  // per-key to en-US without rejecting the browser's primary locale bundle.
  document.l10n?.addResourceIds([{ path: "zen-tab-archive.ftl", optional: true }]);
  onCleanup(() => {
    try {
      document.l10n?.removeResourceIds?.(["zen-tab-archive.ftl"]);
    } catch {}
  });
  step("styles", loadStyles);
  step("activity tracking", trackTabActivity);
  step("pending review panel", setupPendingReviewPanel);
  step("library", setupLibrarySection);
  step("urlbar search mode", setupUrlbarSearchMode);
  step("keys", setupCommandsAndKeys);
  step("menu bar", setupMenubar);
  step("tab context menu", setupTabContextMenu);
  step("workspace context menu", setupWorkspaceContextMenu);

  await TabArchive.load().catch(() =>
    toast("zen-tab-archive-toast-load-failed", { timeout: 4000 })
  );
  await Promise.all([
    SessionStore.promiseAllWindowsRestored,
    window.gZenWorkspaces?.promiseInitialized,
  ]).catch(console.error);

  if (tornDown || window.closed) {
    return;
  }

  const currentSpaces = spaces();
  if (currentSpaces.length) {
    TabArchive.pruneWorkspaceSettings(currentSpaces.map(space => space.uuid)).catch(console.error);
  }

  TabArchive.registerWindow(window, {
    scanAndArchive,
    restoreEntries,
    refreshPendingBucket,
    getProtectedSyncIds,
    onUrlbarSuggestionsChanged: () => urlbarRefreshHook?.(),
  });
  TabArchive.startupDone();
  if (TabArchive.isAutoArchiveEnabled() && TabArchive.shouldAskBeforeArchive()) {
    // Stay calm on startup: pre-existing pending tabs don't light up the new-item dot.
    refreshPendingBucket({ notifyNew: false, markAllSeen: true });
  }
}

if (!isUnsupportedWindow) {
  // Tear down any previous instance in this window first so toggling/reloading
  // the mod in Sine never leaves duplicate menus, listeners, or wrappers behind.
  try {
    window.gZenTabArchive?.teardown?.();
  } catch {}

  // Live bridge so a previously registered `zen-tab-archive-library-section`
  // custom element always delegates to the active module after Sine reloads.
  libraryBridge = {
    toast,
    saveFailed,
    spaces,
    getPendingSpaceFilter,
    setPendingSpaceFilter,
    syncUrlDomainExclusionItems,
    el,
    startOfDay,
  };
  window.__zenTabArchiveLibraryBridge = libraryBridge;

  // Exposed for Browser Console debugging, scripting, and clean hot-reload teardown.
  windowApi = {
    archiveTabs,
    archiveSelectedTabs,
    archiveAllUnpinnedInSpace,
    reopenLastArchivedTab,
    showArchivedTabs,
    openArchivedForSpace,
    refreshPendingBucket,
    openPendingReview: () => engine.openPendingReview(),
    showRestoreFailedToast: () => toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 }),
    sweepNow: (opts = { force: true }) => TabArchive.runAutoArchiveSweep(opts),
    teardown,
    store: TabArchive,
  };
  window.gZenTabArchive = windowApi;

  window.addUnloadListener?.(teardown);
  window.addEventListener("unload", teardown, { once: true });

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
    onCleanup(() => {
      try {
        Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
      } catch {}
    });
  }
}
