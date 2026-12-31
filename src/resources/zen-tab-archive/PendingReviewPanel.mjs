/* Pending Archive Review Panel UI for Zen Tab Archive.
 *
 * Extracted as a standalone dependency-injected module (free of Mozilla/Firefox
 * globals) so all interaction logic, selection semantics, popup sequencing, and
 * unseen tracking can be verified with Node unit tests.
 */

import {
  PENDING_SORT_MODES,
  SNOOZE_DURATION_PRESETS,
  countPendingByWorkspace,
  formatDurationShort,
  groupPendingBySpace,
  groupPendingDescriptors,
  parseDuration,
  safeIconUrl,
  sortPendingItems,
} from "./ArchiveLogic.mjs";

const XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
const HTML_NS = "http://www.w3.org/1999/xhtml";

function cssEscape(value, win = null) {
  if (typeof win?.CSS?.escape === "function") {
    return win.CSS.escape(value);
  }
  if (typeof globalThis.CSS?.escape === "function") {
    return globalThis.CSS.escape(value);
  }
  return String(value).replace(/["\\]/g, "\\$&");
}

function setMenuChecked(item, checked) {
  if (checked) {
    item.setAttribute("checked", "true");
  } else {
    item.removeAttribute("checked");
  }
}

/**
 * Mounts and controls the Pending Archive Review Panel inside a browser window.
 *
 * @param {{
 *   document: Document,
 *   window: Window,
 *   store: object,
 *   engine: object,
 * }} deps
 * @returns {{
 *   isOpen: () => boolean,
 *   toggle: (anchor: Element|null, workspaceId: string) => void,
 *   openFromToast: (toastEl?: Element|null) => void,
 *   refreshIfOpen: () => void,
 *   close: () => void,
 *   destroy: () => void,
 * }|null}
 */
export function createPendingReviewPanel({ document, window, store, engine }) {
  const zenIcons = engine.zenIcons ?? "chrome://browser/skin/zen-icons/";
  const popupSet = document.getElementById("mainPopupSet");
  if (!popupSet) {
    return null;
  }

  const el = (tag, attrs = {}, children = []) => {
    const [ns, name] = tag.startsWith("html:") ? [HTML_NS, tag.slice(5)] : [XUL_NS, tag];
    const node = document.createElementNS(ns, name);
    for (const [key, value] of Object.entries(attrs)) {
      if (value === undefined || value === null || value === false) {
        continue;
      }
      if (key === "text") {
        node.textContent = value;
      } else if (key.startsWith("on")) {
        node.addEventListener(key.slice(2), value);
      } else {
        node.setAttribute(key, value === true ? "true" : value);
      }
    }
    node.append(...children);
    return node;
  };

  const setL10n = (node, id, args) => {
    if (document.l10n?.setAttributes) {
      if (args !== undefined) {
        document.l10n.setAttributes(node, id, args);
      } else {
        document.l10n.setAttributes(node, id);
      }
      return;
    }
    node.setAttribute("data-l10n-id", id);
    if (args !== undefined) {
      node.setAttribute("data-l10n-args", JSON.stringify(args));
    } else {
      node.removeAttribute("data-l10n-args");
    }
  };

  document.getElementById("zen-tab-archive-pending-panel")?.remove();
  document.getElementById("zen-tab-archive-pending-delay-menu")?.remove();
  document.getElementById("zen-tab-archive-pending-sort-menu")?.remove();
  document.getElementById("zen-tab-archive-pending-row-menu")?.remove();

  let scopeMode = "space"; // "space" | "all"
  let scopeWorkspaceId = "";
  let currentAnchor = null;
  let delayTargets = [];
  let rowMenuItem = null;
  let rowMenuRow = null;
  let pendingRowMenuReopen = null;
  let pendingPanelReopen = null;
  let archivingInProgress = false;
  let lastSelectedKey = null;
  const selectedTabs = new Set();
  const panelUnseenTabs = new Set();
  const collapsedSpaces = new Set();
  let lastSectionCount = 0;

  const normalizeSort = raw => (PENDING_SORT_MODES.includes(raw) ? raw : "newest");
  let sortMode = normalizeSort(engine.readSortPref());

  const titleEl = el("html:span", {
    class: "zen-tab-archive-pending-title",
    "data-l10n-id": "zen-tab-archive-pending-panel-title",
  });
  const countBadgeEl = el("html:span", { class: "zen-tab-archive-pending-count" });

  const sortLabelEl = el("html:span", {
    class: "zen-tab-archive-pending-sort-label",
    "data-l10n-id": `zen-tab-archive-pending-sort-${sortMode}`,
  });
  const sortBtn = el(
    "html:button",
    {
      type: "button",
      class: "zen-tab-archive-pending-sort-btn",
      "data-l10n-id": "zen-tab-archive-pending-sort-tooltip",
      hidden: true,
    },
    [
      el("html:img", {
        class: "zen-tab-archive-pending-sort-icon",
        src: `${zenIcons}circle-bars-filter.svg`,
        alt: "",
      }),
      sortLabelEl,
    ]
  );

  const scopeSpaceBtn = el("html:button", {
    type: "button",
    class: "zen-tab-archive-pending-scope-btn",
  });
  const scopeAllBtn = el("html:button", {
    type: "button",
    class: "zen-tab-archive-pending-scope-btn",
  });
  const scopeBar = el("html:div", { class: "zen-tab-archive-pending-scope", hidden: true }, [
    scopeSpaceBtn,
    scopeAllBtn,
  ]);

  const header = el("html:div", { class: "zen-tab-archive-pending-header" }, [
    el("html:div", { class: "zen-tab-archive-pending-heading" }, [
      el("html:div", { class: "zen-tab-archive-pending-heading-left" }, [titleEl, countBadgeEl]),
      sortBtn,
    ]),
    scopeBar,
  ]);

  const selectAllCheck = el("html:input", {
    type: "checkbox",
    class: "zen-tab-archive-pending-check zen-tab-archive-pending-select-all",
  });
  const selectAllLabel = el("html:span", {
    class: "zen-tab-archive-pending-select-all-label",
    "data-l10n-id": "zen-tab-archive-pending-select-all-label",
  });
  const selectAllWrap = el(
    "html:label",
    {
      class: "zen-tab-archive-pending-select-all-wrap",
      "data-l10n-id": "zen-tab-archive-pending-select-all",
    },
    [selectAllCheck, selectAllLabel]
  );
  const selectedStatusEl = el("html:span", {
    class: "zen-tab-archive-pending-selected-status",
    hidden: true,
  });
  const listBar = el("html:div", { class: "zen-tab-archive-pending-list-bar" }, [
    selectAllWrap,
    selectedStatusEl,
  ]);

  const listEl = el("html:div", { class: "zen-tab-archive-pending-list" });

  const keepAllBtn = el("html:button", {
    type: "button",
    class: "zen-tab-archive-pending-footer-btn",
    "data-l10n-id": "zen-tab-archive-pending-keep-all",
  });
  const delayAllBtn = el(
    "html:button",
    {
      type: "button",
      class: "zen-tab-archive-pending-footer-btn zen-tab-archive-pending-delay-btn",
      "data-l10n-id": "zen-tab-archive-pending-delay-all",
    },
    [
      el("html:span", { "data-l10n-id": "zen-tab-archive-pending-delay-all-label" }),
      el("html:img", {
        class: "zen-tab-archive-pending-btn-chevron",
        src: `${zenIcons}arrow-down.svg`,
        alt: "",
      }),
    ]
  );
  const archiveAllBtn = el("html:button", {
    type: "button",
    class: "zen-tab-archive-pending-footer-btn primary",
    "data-l10n-id": "zen-tab-archive-pending-archive-all",
    "data-l10n-args": JSON.stringify({ tabCount: 0 }),
  });

  const footer = el("html:div", { class: "zen-tab-archive-pending-footer" }, [
    el("html:div", { class: "zen-tab-archive-pending-footer-left" }, [keepAllBtn, delayAllBtn]),
    archiveAllBtn,
  ]);

  const container = el("html:div", { class: "zen-tab-archive-pending-container" }, [
    header,
    listBar,
    listEl,
    footer,
  ]);

  const panel = el(
    "panel",
    {
      id: "zen-tab-archive-pending-panel",
      type: "arrow",
      flip: "slide",
      noautofocus: "true",
      norolluponanchor: "true",
    },
    [container]
  );

  const buildDelayMenuItems = () => [
    ...SNOOZE_DURATION_PRESETS.map(preset => {
      const ms = parseDuration(preset);
      const label =
        (ms
          ? engine.formatDuration?.(ms, { unitDisplay: "long" }) ?? formatDurationShort(ms)
          : null) || preset;
      return el("menuitem", {
        label,
        "data-delay-preset": preset,
      });
    }),
    el("menuseparator"),
    el("menuitem", {
      "data-delay-custom": "true",
      "data-l10n-id": "zen-tab-archive-workspace-custom",
    }),
  ];

  const delayMenu = el(
    "menupopup",
    { id: "zen-tab-archive-pending-delay-menu" },
    buildDelayMenuItems()
  );

  const sortMenu = el(
    "menupopup",
    { id: "zen-tab-archive-pending-sort-menu" },
    PENDING_SORT_MODES.map(mode =>
      el("menuitem", {
        type: "radio",
        name: "zen-tab-archive-pending-sort",
        "data-sort-mode": mode,
        "data-l10n-id": `zen-tab-archive-pending-sort-item-${mode}`,
        checked: mode === sortMode,
      })
    )
  );

  const rowDelayPopup = el("menupopup", {}, buildDelayMenuItems());
  const rowMenu = el("menupopup", { id: "zen-tab-archive-pending-row-menu" }, [
    el("menuitem", {
      "data-action": "archive-now",
      "data-l10n-id": "zen-tab-archive-pending-row-archive-now",
    }),
    el("menuitem", {
      "data-action": "keep",
      "data-l10n-id": "zen-tab-archive-pending-row-keep",
      "data-l10n-args": JSON.stringify({ tabCount: 1 }),
    }),
    el(
      "menu",
      {
        "data-action": "delay-submenu",
        "data-l10n-id": "zen-tab-archive-pending-row-delay",
      },
      [rowDelayPopup]
    ),
    el("menuitem", {
      "data-action": "pin",
      "data-l10n-id": "zen-tab-archive-pending-row-pin",
    }),
    el("menuseparator"),
    el("menuitem", {
      "data-action": "exclude-tab",
      "data-l10n-id": "zen-tab-archive-pending-row-exclude-tab",
      "data-l10n-args": JSON.stringify({ tabCount: 1 }),
    }),
    el("menuitem", {
      "data-action": "exclude-url",
      "data-l10n-id": "zen-tab-archive-pending-row-exclude-url",
    }),
    el("menuitem", {
      "data-action": "exclude-domain",
      "data-l10n-id": "zen-tab-archive-pending-row-exclude-domain",
      "data-l10n-args": JSON.stringify({ domain: "" }),
    }),
  ]);

  popupSet.append(panel, delayMenu, sortMenu, rowMenu);

  const isPopupOpen = popup => popup.state === "open" || popup.state === "showing";

  const hideChildPopups = () => {
    pendingRowMenuReopen = null;
    for (const popup of [rowMenu, delayMenu, sortMenu]) {
      if (isPopupOpen(popup)) {
        popup.hidePopup();
      }
    }
    delayTargets = [];
  };

  sortBtn.addEventListener("click", () => {
    for (const mi of sortMenu.querySelectorAll("menuitem[data-sort-mode]")) {
      setMenuChecked(mi, mi.dataset.sortMode === sortMode);
    }
    sortMenu.openPopup(sortBtn, "after_end", 0, 4, false, false);
  });

  sortMenu.addEventListener("command", event => {
    const mode = event.target.dataset.sortMode;
    if (!mode || !PENDING_SORT_MODES.includes(mode) || mode === sortMode) {
      return;
    }
    sortMode = mode;
    try {
      engine.writeSortPref(mode);
    } catch {}
    lastSelectedKey = null;
    renderPanel();
  });

  const visibleDescriptors = () => {
    const descriptors = engine.getPendingDescriptors();
    if (scopeMode === "all" || !scopeWorkspaceId) {
      return descriptors;
    }
    return descriptors.filter(desc => desc.workspaceId === scopeWorkspaceId);
  };

  const activeTargetTabs = () => {
    const shownTabs = visibleDescriptors().map(d => d.tab);
    const chosen = shownTabs.filter(tab => selectedTabs.has(tab));
    return chosen.length ? chosen : shownTabs;
  };

  const handleDelayCommand = event => {
    const preset = event.target.dataset.delayPreset;
    if (preset) {
      const ms = parseDuration(preset);
      if (ms && delayTargets.length) {
        lastSelectedKey = null;
        engine.snoozeTabs(delayTargets, ms, { showFeedback: true });
      }
      return true;
    }
    if (event.target.dataset.delayCustom) {
      if (delayTargets.length) {
        const targets = [...delayTargets];
        panel.hidePopup();
        engine.promptCustomDelay(targets);
      }
      return true;
    }
    return false;
  };

  delayMenu.addEventListener("command", handleDelayCommand);

  async function runArchiveAction(tabs, { clearSelection = false } = {}) {
    if (archivingInProgress || !tabs.length) {
      return [];
    }
    archivingInProgress = true;
    keepAllBtn.disabled = true;
    delayAllBtn.disabled = true;
    archiveAllBtn.disabled = true;
    try {
      const archived = await engine.archiveTabs(tabs, { reason: "manual", showToast: true });
      if (clearSelection && archived?.length) {
        selectedTabs.clear();
        lastSelectedKey = null;
      }
      return archived;
    } finally {
      archivingInProgress = false;
      engine.refreshPendingBucket({ notifyNew: false });
    }
  }

  rowMenu.addEventListener("command", event => {
    if (!rowMenuItem) {
      return;
    }
    const tabs = rowMenuItem.descriptors.map(d => d.tab);
    delayTargets = tabs;
    if (handleDelayCommand(event)) {
      return;
    }
    switch (event.target.dataset.action) {
      case "archive-now":
        runArchiveAction(tabs);
        break;
      case "keep":
        lastSelectedKey = null;
        engine.keepTabsOpen(tabs);
        break;
      case "pin":
        if (tabs.length === 1) {
          lastSelectedKey = null;
          engine.pinPendingTab(tabs[0]);
        }
        break;
      case "exclude-tab":
        lastSelectedKey = null;
        engine.setTabsExcluded(tabs, true, { showFeedback: true });
        break;
      case "exclude-url":
        if (tabs.length === 1) {
          engine.toggleUrlExclusion(engine.getTabUrlForExclusion(tabs[0]), "add");
        }
        break;
      case "exclude-domain":
        if (tabs.length === 1) {
          engine.toggleDomainExclusion(engine.getTabUrlForExclusion(tabs[0]), "add");
        }
        break;
    }
  });

  rowMenu.addEventListener("popuphidden", event => {
    if (event.target !== rowMenu) {
      return;
    }
    rowMenuRow?.removeAttribute("menu-open");
    rowMenuRow = null;
    rowMenuItem = null;
    const reopen = pendingRowMenuReopen;
    pendingRowMenuReopen = null;
    reopen?.();
  });

  selectAllCheck.addEventListener("change", () => {
    const shownTabs = visibleDescriptors().map(d => d.tab);
    const allSelected = shownTabs.length > 0 && shownTabs.every(tab => selectedTabs.has(tab));
    selectedTabs.clear();
    if (!allSelected) {
      for (const tab of shownTabs) {
        selectedTabs.add(tab);
      }
    }
    lastSelectedKey = null;
    renderPanel();
  });

  const markVisiblePendingSeen = () => {
    const tabs = visibleDescriptors()
      .map(desc => desc?.tab)
      .filter(Boolean);
    if (!tabs.length) {
      return;
    }
    if (typeof engine.markPendingTabsSeen === "function") {
      engine.markPendingTabsSeen(tabs);
      return;
    }
    const seenPendingTabs = engine.getSeenPendingTabs();
    let changed = false;
    for (const tab of tabs) {
      if (!seenPendingTabs.has(tab)) {
        seenPendingTabs.add(tab);
        changed = true;
      }
    }
    if (changed) {
      engine.syncPendingSeparatorButtons();
    }
  };

  const captureUnseenForPanel = () => {
    const isSeen =
      typeof engine.isTabPendingSeen === "function"
        ? (tab, lastAccessed) => engine.isTabPendingSeen(tab, lastAccessed)
        : tab => engine.getSeenPendingTabs().has(tab);
    for (const desc of engine.getPendingDescriptors()) {
      if (desc?.tab && !isSeen(desc.tab, desc.lastAccessed)) {
        panelUnseenTabs.add(desc.tab);
      }
    }
    markVisiblePendingSeen();
  };

  const makeSpaceIconNode = space => {
    const icon = space?.icon;
    if (typeof icon !== "string" || !icon) {
      return null;
    }
    if (icon.includes("/") || icon.endsWith(".svg") || icon.startsWith("data:")) {
      const img = el("html:img", {
        class: "zen-tab-archive-pending-space-icon",
        src: icon,
        alt: "",
      });
      img.addEventListener("error", () => img.remove());
      return img;
    }
    return el("html:span", {
      class: "zen-tab-archive-pending-space-emoji",
      text: icon,
    });
  };

  scopeSpaceBtn.addEventListener("click", () => {
    scopeMode = "space";
    selectedTabs.clear();
    lastSelectedKey = null;
    markVisiblePendingSeen();
    renderPanel();
  });
  scopeAllBtn.addEventListener("click", () => {
    scopeMode = "all";
    selectedTabs.clear();
    lastSelectedKey = null;
    markVisiblePendingSeen();
    renderPanel();
  });

  keepAllBtn.addEventListener("click", () => {
    if (archivingInProgress) {
      return;
    }
    const tabs = activeTargetTabs();
    if (tabs.length) {
      selectedTabs.clear();
      lastSelectedKey = null;
      engine.keepTabsOpen(tabs, { showFeedback: true });
    }
  });

  delayAllBtn.addEventListener("click", () => {
    if (archivingInProgress) {
      return;
    }
    const tabs = activeTargetTabs();
    if (!tabs.length) {
      return;
    }
    delayTargets = tabs;
    delayMenu.openPopup(delayAllBtn, "before_start", 0, -4, false, false);
  });

  archiveAllBtn.addEventListener("click", () => {
    const tabs = activeTargetTabs();
    if (!tabs.length) {
      return;
    }
    runArchiveAction(tabs, { clearSelection: true });
  });

  panel.addEventListener("popuphidden", event => {
    if (event.target !== panel) {
      return;
    }
    hideChildPopups();
    const prevAnchor = currentAnchor;
    const separatorHovered = !!prevAnchor
      ?.closest?.(".pinned-tabs-container-separator")
      ?.matches?.(":hover");
    prevAnchor?.removeAttribute("open");
    if (!separatorHovered) {
      prevAnchor?.removeAttribute("expanded");
    }
    currentAnchor = null;
    selectedTabs.clear();
    panelUnseenTabs.clear();
    collapsedSpaces.clear();
    lastSectionCount = 0;
    lastSelectedKey = null;
    const reopen = pendingPanelReopen;
    pendingPanelReopen = null;
    reopen?.();
  });

  const makeIconBtn = (icon, l10nId, onClick) => {
    const btn = el(
      "html:button",
      {
        type: "button",
        class: "zen-tab-archive-pending-icon-btn",
        "data-l10n-id": l10nId,
      },
      [el("html:img", { src: `${zenIcons}${icon}.svg`, alt: "" })]
    );
    btn.addEventListener("click", event => {
      event.stopPropagation();
      onClick(btn, event);
    });
    return btn;
  };

  function openRowMenu(item, row, anchorBtn) {
    if (isPopupOpen(rowMenu)) {
      pendingRowMenuReopen = () => openRowMenu(item, row, anchorBtn);
      rowMenu.hidePopup();
      return;
    }
    rowMenuRow?.removeAttribute("menu-open");
    rowMenuRow = row;
    rowMenuItem = item;
    row.setAttribute("menu-open", "true");
    const tabCount = item.descriptors.length;
    const isSingle = tabCount === 1;
    const keepItem = rowMenu.querySelector('[data-action="keep"]');
    if (keepItem) {
      setL10n(keepItem, "zen-tab-archive-pending-row-keep", { tabCount });
    }
    const excludeTabItem = rowMenu.querySelector('[data-action="exclude-tab"]');
    if (excludeTabItem) {
      setL10n(excludeTabItem, "zen-tab-archive-pending-row-exclude-tab", {
        tabCount,
      });
    }
    const pinItem = rowMenu.querySelector('[data-action="pin"]');
    if (pinItem) {
      pinItem.hidden = !isSingle;
    }
    const urlItem = rowMenu.querySelector('[data-action="exclude-url"]');
    const domainItem = rowMenu.querySelector('[data-action="exclude-domain"]');
    if (isSingle) {
      const url = engine.getTabUrlForExclusion(item.descriptors[0].tab);
      const urlState = store.getUrlExclusionState(url);
      const domainState = store.getDomainExclusionState(url);
      if (urlItem) {
        urlItem.hidden = !urlState.url || urlState.matched;
      }
      if (domainItem) {
        domainItem.hidden = !domainState.domain || domainState.matched;
        if (!domainItem.hidden) {
          setL10n(domainItem, "zen-tab-archive-pending-row-exclude-domain", {
            domain: domainState.domain,
          });
        }
      }
    } else {
      if (urlItem) {
        urlItem.hidden = true;
      }
      if (domainItem) {
        domainItem.hidden = true;
      }
    }
    rowMenu.openPopup(anchorBtn, "after_end", 0, 2, false, false);
  }

  function renderPanel() {
    const pendingDescriptors = engine.getPendingDescriptors();
    if (!pendingDescriptors.length) {
      panel.hidePopup();
      return;
    }
    const countsBySpace = countPendingByWorkspace(pendingDescriptors);
    const spaceCount = scopeWorkspaceId ? countsBySpace.get(scopeWorkspaceId) || 0 : 0;
    const totalCount = pendingDescriptors.length;
    const hasOtherSpaces = totalCount > spaceCount;

    if (scopeMode === "space" && spaceCount === 0 && totalCount > 0) {
      scopeMode = "all";
      collapsedSpaces.clear();
      markVisiblePendingSeen();
    }

    scopeBar.hidden = !scopeWorkspaceId || !hasOtherSpaces || spaceCount === 0;
    if (!scopeBar.hidden) {
      setL10n(scopeSpaceBtn, "zen-tab-archive-pending-scope-space", {
        count: spaceCount,
      });
      setL10n(scopeAllBtn, "zen-tab-archive-pending-scope-all", {
        count: totalCount,
      });
      scopeSpaceBtn.classList.toggle("active", scopeMode === "space");
      scopeAllBtn.classList.toggle("active", scopeMode === "all");
    }

    const shown = visibleDescriptors();
    const shownTabSet = new Set(shown.map(d => d.tab));
    for (const tab of [...selectedTabs]) {
      if (!shownTabSet.has(tab)) {
        selectedTabs.delete(tab);
      }
    }

    const rawGroups = groupPendingDescriptors(shown);
    const sortedGroups = sortPendingItems(rawGroups, sortMode);
    const canMultiSelect = sortedGroups.length >= 2;
    if (!canMultiSelect && selectedTabs.size) {
      selectedTabs.clear();
      lastSelectedKey = null;
    }
    const selectedCount = selectedTabs.size;
    const hasSelection = canMultiSelect && selectedCount > 0;
    const hasItems = shown.length > 0;

    container.classList.toggle("has-selection", hasSelection);
    container.classList.toggle("single-entry", !canMultiSelect);
    listBar.hidden = !canMultiSelect;
    sortBtn.hidden = sortedGroups.length < 2;
    setL10n(sortLabelEl, `zen-tab-archive-pending-sort-${sortMode}`);
    countBadgeEl.hidden = !scopeBar.hidden;
    countBadgeEl.textContent = String(shown.length);

    selectAllCheck.disabled = !hasItems;
    selectAllCheck.checked = hasItems && selectedCount === shown.length;
    selectAllCheck.indeterminate = hasSelection && selectedCount < shown.length;

    selectedStatusEl.hidden = !hasSelection;
    if (hasSelection) {
      setL10n(selectedStatusEl, "zen-tab-archive-pending-selected-count", {
        count: selectedCount,
      });
    }

    if (hasSelection) {
      setL10n(keepAllBtn, "zen-tab-archive-pending-keep-selected", {
        tabCount: selectedCount,
      });
      setL10n(archiveAllBtn, "zen-tab-archive-pending-archive-selected", {
        tabCount: selectedCount,
      });
    } else {
      setL10n(keepAllBtn, "zen-tab-archive-pending-keep-all");
      setL10n(archiveAllBtn, "zen-tab-archive-pending-archive-all", {
        tabCount: shown.length,
      });
    }

    keepAllBtn.disabled = !hasItems || archivingInProgress;
    delayAllBtn.disabled = !hasItems || archivingInProgress;
    archiveAllBtn.disabled = !hasItems || archivingInProgress;

    const spaceList = engine.spaces();
    const allSpaces = new Map(spaceList.map(space => [space.uuid, space]));
    const activeWs = scopeWorkspaceId || engine.getActiveWorkspaceId() || "";
    const spaceSections =
      scopeMode === "all"
        ? groupPendingBySpace(
            sortedGroups,
            spaceList.map(space => space.uuid),
            activeWs
          )
        : [{ workspaceId: activeWs, items: sortedGroups, tabCount: shown.length }];
    const showSpaceHeaders =
      scopeMode === "all" &&
      (spaceSections.length > 1 ||
        (spaceSections.length === 1 &&
          allSpaces.size > 1 &&
          !!spaceSections[0].workspaceId &&
          spaceSections[0].workspaceId !== activeWs));
    if (showSpaceHeaders && spaceSections.length === 1 && lastSectionCount > 1) {
      collapsedSpaces.clear();
    }
    lastSectionCount = showSpaceHeaders ? spaceSections.length : 0;

    const getVisibleDisplayGroups = () =>
      spaceSections.flatMap(section =>
        showSpaceHeaders && collapsedSpaces.has(section.workspaceId || "") ? [] : section.items
      );

    const toggleRowSelection = (itemKey, { range = false } = {}) => {
      const visibleGroups = getVisibleDisplayGroups();
      const index = visibleGroups.findIndex(item => item.key === itemKey);
      if (index < 0) {
        return;
      }
      const targetItem = visibleGroups[index];
      const targetTabs = targetItem.descriptors.map(d => d.tab);
      const shouldSelect = !targetTabs.every(tab => selectedTabs.has(tab));
      const anchorIndex = lastSelectedKey
        ? visibleGroups.findIndex(item => item.key === lastSelectedKey)
        : -1;
      if (range && anchorIndex >= 0) {
        const start = Math.min(anchorIndex, index);
        const end = Math.max(anchorIndex, index);
        for (let idx = start; idx <= end; idx++) {
          for (const d of visibleGroups[idx].descriptors) {
            if (shouldSelect) {
              selectedTabs.add(d.tab);
            } else {
              selectedTabs.delete(d.tab);
            }
          }
        }
      } else {
        for (const tab of targetTabs) {
          if (shouldSelect) {
            selectedTabs.add(tab);
          } else {
            selectedTabs.delete(tab);
          }
        }
      }
      lastSelectedKey = itemKey;
      renderPanel();
    };

    const buildRow = item => {
      const lead = item.descriptors[0];
      const tabs = item.descriptors.map(d => d.tab);
      const isSelected = tabs.every(tab => selectedTabs.has(tab));
      const isUnseen = tabs.some(tab => panelUnseenTabs.has(tab));
      const isSplit = item.type === "split";
      const titleText = isSplit
        ? item.descriptors.map(d => d.tab.zenStaticLabel || d.tab.label || d.url).join(" · ")
        : lead.tab.zenStaticLabel || lead.tab.label || lead.url;
      const image = lead.tab.getAttribute?.("image") || "";
      const iconEl = el("html:img", {
        class: "zen-tab-archive-pending-favicon",
        src: safeIconUrl(image, lead.url),
        alt: "",
      });
      iconEl.addEventListener("error", () => {
        const fallback = `${zenIcons}selectable/globe.svg`;
        if (iconEl.src !== fallback) {
          iconEl.src = fallback;
        }
      });

      const subParts = [];
      subParts.push(
        el("html:span", { class: "zen-tab-archive-pending-host", text: engine.hostOf(lead.url) })
      );
      const idleAge = engine.relativeAgeText(item.latestLastAccessed);
      if (idleAge) {
        subParts.push(el("html:span", { class: "zen-tab-archive-pending-sep", text: "·" }));
        subParts.push(el("html:span", { class: "zen-tab-archive-pending-idle", text: idleAge }));
      }
      if (isSplit) {
        subParts.push(el("html:span", { class: "zen-tab-archive-pending-sep", text: "·" }));
        subParts.push(
          el("html:span", {
            class: "zen-tab-archive-split",
            "data-l10n-id": "zen-tab-archive-library-split-badge",
            "data-l10n-args": JSON.stringify({ count: item.descriptors.length }),
          })
        );
      }
      if (!showSpaceHeaders && scopeMode === "all" && allSpaces.size > 1) {
        const sp = allSpaces.get(item.workspaceId);
        if (sp) {
          const spIcon = sp.icon && !sp.icon.includes("/") ? `${sp.icon} ` : "";
          subParts.push(el("html:span", { class: "zen-tab-archive-pending-sep", text: "·" }));
          subParts.push(
            el("html:span", {
              class: "zen-tab-archive-pending-space",
              text: `${spIcon}${sp.name}`,
            })
          );
        }
      }

      const checkbox = el("html:input", {
        type: "checkbox",
        class: "zen-tab-archive-pending-check",
        "data-l10n-id": "zen-tab-archive-pending-row-check",
        checked: isSelected,
      });
      checkbox.addEventListener("click", event => {
        event.stopPropagation();
        toggleRowSelection(item.key, { range: event.shiftKey });
      });

      const rowTooltip = isSplit
        ? item.descriptors
            .map(d => {
              const t = d.tab.zenStaticLabel || d.tab.label || d.url;
              return t && t !== d.url ? `${t}\n${d.url}` : d.url;
            })
            .join("\n\n")
        : titleText && titleText !== lead.url
          ? `${titleText}\n${lead.url}`
          : lead.url;

      let row;
      const actions = [
        makeIconBtn("check", "zen-tab-archive-pending-row-keep-tooltip", () => {
          lastSelectedKey = null;
          engine.keepTabsOpen(tabs);
        }),
      ];
      if (!isSplit) {
        actions.push(
          makeIconBtn("pin", "zen-tab-archive-pending-row-pin-tooltip", () => {
            lastSelectedKey = null;
            engine.pinPendingTab(lead.tab);
          })
        );
      }
      actions.push(
        makeIconBtn("menu", "zen-tab-archive-pending-row-more-tooltip", btn => {
          openRowMenu(item, row, btn);
        })
      );

      const titleRow = el("html:div", { class: "zen-tab-archive-pending-row-title-wrap" }, [
        ...(isUnseen
          ? [
              el("html:span", {
                class: "zen-tab-archive-pending-row-dot",
                "data-l10n-id": "zen-tab-archive-pending-row-new",
              }),
            ]
          : []),
        el("html:div", { class: "zen-tab-archive-pending-row-title", text: titleText }),
      ]);

      row = el(
        "html:div",
        {
          class: `zen-tab-archive-pending-row${isSelected ? " selected" : ""}${isUnseen ? " unseen" : ""}`,
          "data-item-key": item.key,
          tabindex: "0",
        },
        [
          checkbox,
          iconEl,
          el("html:div", { class: "zen-tab-archive-pending-row-text", title: rowTooltip }, [
            titleRow,
            el("html:div", { class: "zen-tab-archive-pending-row-sub" }, subParts),
          ]),
          el("html:div", { class: "zen-tab-archive-pending-row-actions" }, actions),
        ]
      );

      row.addEventListener("click", event => {
        if (
          canMultiSelect &&
          (event.ctrlKey || event.metaKey || event.shiftKey || selectedTabs.size > 0)
        ) {
          event.preventDefault();
          toggleRowSelection(item.key, { range: event.shiftKey });
          return;
        }
        panel.hidePopup();
        engine.selectTab(lead.tab);
      });
      row.addEventListener("keydown", event => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (event.key === " " && canMultiSelect) {
          event.preventDefault();
          toggleRowSelection(item.key, { range: event.shiftKey });
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          panel.hidePopup();
          engine.selectTab(lead.tab);
        }
      });

      return row;
    };

    const listNodes = [];
    for (const section of spaceSections) {
      if (showSpaceHeaders) {
        const wsKey = section.workspaceId || "";
        const isCollapsed = collapsedSpaces.has(wsKey);
        const sp = allSpaces.get(section.workspaceId);
        const iconNode = makeSpaceIconNode(sp);
        const chevronEl = el("html:img", {
          class: "zen-tab-archive-pending-space-chevron",
          src: `${zenIcons}arrow-down.svg`,
          alt: "",
        });
        const leadingSlot = el(
          "html:span",
          {
            class: `zen-tab-archive-pending-space-leading${iconNode ? " has-icon" : ""}`,
          },
          [...(iconNode ? [iconNode] : []), chevronEl]
        );
        const nameWrap = el("html:span", { class: "zen-tab-archive-pending-space-name-wrap" }, [
          leadingSlot,
          el("html:span", {
            class: "zen-tab-archive-pending-space-name",
            text: sp?.name || section.workspaceId || "Space",
          }),
        ]);
        const sectionTabs = section.items.flatMap(item => item.descriptors.map(d => d.tab));
        const sectionSelectedCount = sectionTabs.filter(tab => selectedTabs.has(tab)).length;
        const sectionHasUnseen = sectionTabs.some(tab => panelUnseenTabs.has(tab));
        const countText =
          sectionSelectedCount > 0
            ? `${sectionSelectedCount} / ${section.tabCount}`
            : String(section.tabCount);
        const headerBtn = el(
          "html:button",
          {
            type: "button",
            class: "zen-tab-archive-pending-space-header",
            "aria-expanded": String(!isCollapsed),
          },
          [
            nameWrap,
            el("html:span", { class: "zen-tab-archive-pending-space-meta" }, [
              ...(sectionHasUnseen
                ? [el("html:span", { class: "zen-tab-archive-pending-space-dot" })]
                : []),
              el("html:span", {
                class: "zen-tab-archive-pending-space-count",
                text: countText,
              }),
            ]),
          ]
        );
        const bodyInner = el(
          "html:div",
          { class: "zen-tab-archive-pending-space-body-inner" },
          section.items.map(item => buildRow(item))
        );
        const bodyEl = el("html:div", { class: "zen-tab-archive-pending-space-body" }, [bodyInner]);
        bodyEl.inert = isCollapsed;
        const groupEl = el(
          "html:div",
          {
            class: `zen-tab-archive-pending-space-group${isCollapsed ? " collapsed" : ""}`,
          },
          [headerBtn, bodyEl]
        );
        headerBtn.addEventListener("click", () => {
          const nextCollapsed = !groupEl.classList.contains("collapsed");
          if (nextCollapsed) {
            collapsedSpaces.add(wsKey);
          } else {
            collapsedSpaces.delete(wsKey);
          }
          bodyEl.inert = nextCollapsed;
          groupEl.classList.toggle("collapsed", nextCollapsed);
          headerBtn.setAttribute("aria-expanded", String(!nextCollapsed));
        });
        listNodes.push(groupEl);
      } else {
        for (const item of section.items) {
          listNodes.push(buildRow(item));
        }
      }
    }

    // Dismiss any open row context menu before replacing the row nodes it anchors to.
    if (isPopupOpen(rowMenu)) {
      pendingRowMenuReopen = null;
      rowMenu.hidePopup();
    }

    const activeEl = document.activeElement;
    const focusedRow =
      activeEl && listEl.contains(activeEl)
        ? activeEl.closest(".zen-tab-archive-pending-row")
        : null;
    const focusKey = focusedRow?.dataset.itemKey || null;
    const focusWasCheck = !!activeEl?.matches?.(".zen-tab-archive-pending-check");

    listEl.replaceChildren(...listNodes);

    if (focusKey) {
      const nextRow = listEl.querySelector(
        `.zen-tab-archive-pending-row[data-item-key="${cssEscape(focusKey, window)}"]`
      );
      const focusTarget = focusWasCheck
        ? nextRow?.querySelector(".zen-tab-archive-pending-check") || nextRow
        : nextRow;
      focusTarget?.focus?.({ preventScroll: true });
    }
  }

  function isVisibleAnchor(node) {
    if (!node?.isConnected || node.hidden || node.closest?.("zen-workspace:not([active])")) {
      return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findActiveSeparatorButton() {
    const activeWs = engine.getActiveWorkspaceId() || "";
    if (activeWs) {
      const btn = document.querySelector(
        `.zen-workspace-pinned-tabs-section[zen-workspace-id="${cssEscape(activeWs, window)}"]:not([zen-library-copy]) .zen-tab-archive-pending-button:not([hidden])`
      );
      if (isVisibleAnchor(btn)) {
        return { btn, wsId: activeWs };
      }
    }
    return null;
  }

  function findFallbackAnchor() {
    const activeWs = engine.getActiveWorkspaceId() || "";
    const candidates = [
      activeWs
        ? document.querySelector(
            `zen-workspace[id="${cssEscape(activeWs, window)}"] .zen-current-workspace-indicator`
          )
        : null,
      document.querySelector("zen-workspace[active] .zen-current-workspace-indicator:not([hidden])"),
      document.getElementById("zen-workspaces-button"),
      document.getElementById("navigator-toolbox"),
      document.documentElement,
    ];
    return candidates.find(isVisibleAnchor) || document.documentElement;
  }

  function open(anchor, workspaceId, { preferAll = false, screenAnchor = null } = {}) {
    engine.refreshPendingBucket({ notifyNew: false });
    const pendingDescriptors = engine.getPendingDescriptors();
    if (!pendingDescriptors.length) {
      return;
    }
    sortMode = normalizeSort(engine.readSortPref());
    engine.hidePendingToast?.();
    scopeWorkspaceId = workspaceId || engine.getActiveWorkspaceId() || "";
    const countsBySpace = countPendingByWorkspace(pendingDescriptors);
    scopeMode =
      preferAll || !scopeWorkspaceId || !(countsBySpace.get(scopeWorkspaceId) > 0)
        ? "all"
        : "space";
    panelUnseenTabs.clear();
    captureUnseenForPanel();
    renderPanel();

    currentAnchor?.removeAttribute("open");
    currentAnchor = screenAnchor ? null : isVisibleAnchor(anchor) ? anchor : null;
    currentAnchor?.setAttribute("open", "true");

    if (screenAnchor && typeof panel.openPopupAtScreenRect === "function") {
      panel.openPopupAtScreenRect(
        screenAnchor.position,
        screenAnchor.x,
        screenAnchor.y,
        screenAnchor.width,
        screenAnchor.height,
        false,
        false
      );
      return;
    }

    const target = currentAnchor || findFallbackAnchor();
    panel.openPopup(target, "after_start", 0, 4, false, false);
  }

  return {
    isOpen() {
      return isPopupOpen(panel);
    },
    toggle(anchor, workspaceId) {
      if (isPopupOpen(panel)) {
        const sameAnchor = currentAnchor === anchor;
        pendingPanelReopen = sameAnchor ? null : () => open(anchor, workspaceId);
        panel.hidePopup();
        return;
      }
      open(anchor, workspaceId);
    },
    openFromToast(toastEl = null) {
      const toastNode =
        toastEl ||
        [...(document.getElementById("zen-toast-container")?.children ?? [])].find(
          child =>
            child._messageId === "zen-tab-archive-toast-pending" ||
            child.querySelector?.("#zen-tab-archive-toast-pending-review")
        ) ||
        null;
      let screenAnchor = null;
      if (
        isVisibleAnchor(toastNode) &&
        typeof panel.openPopupAtScreenRect === "function" &&
        Number.isFinite(window.mozInnerScreenX) &&
        Number.isFinite(window.mozInnerScreenY)
      ) {
        const rect = toastNode.getBoundingClientRect();
        const rightSide = document.documentElement?.getAttribute?.("zen-right-side") === "true";
        const isRtl = window.getComputedStyle?.(document.documentElement)?.direction === "rtl";
        screenAnchor = {
          position: rightSide !== isRtl ? "after_start" : "after_end",
          x: Math.round(window.mozInnerScreenX + rect.left),
          y: Math.round(window.mozInnerScreenY + rect.top),
          width: Math.round(rect.width),
          height: Math.round(rect.height + 6),
        };
      }
      const doOpen = () => {
        const activeWs = engine.getActiveWorkspaceId() || "";
        const found = screenAnchor ? null : findActiveSeparatorButton();
        const activeHasPending = engine
          .getPendingDescriptors()
          .some(d => d.workspaceId === activeWs);
        open(found?.btn ?? null, activeWs || found?.wsId || "", {
          preferAll: !activeHasPending,
          screenAnchor,
        });
      };
      if (isPopupOpen(panel)) {
        pendingPanelReopen = doOpen;
        panel.hidePopup();
        return;
      }
      doOpen();
    },
    refreshIfOpen() {
      if (isPopupOpen(panel)) {
        captureUnseenForPanel();
        renderPanel();
      }
    },
    close() {
      pendingPanelReopen = null;
      hideChildPopups();
      if (isPopupOpen(panel)) {
        panel.hidePopup();
      }
    },
    destroy() {
      pendingPanelReopen = null;
      hideChildPopups();
      if (isPopupOpen(panel)) {
        panel.hidePopup();
      }
      panel.remove();
      delayMenu.remove();
      sortMenu.remove();
      rowMenu.remove();
    },
  };
}
