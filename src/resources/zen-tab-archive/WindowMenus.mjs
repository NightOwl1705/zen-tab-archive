/* Zen Tab Archive: window commands, keyboard shortcuts, and XUL menus.
 *
 * Pure UI entry-point layer (Layer 4): constructs XUL commands/keys, Menubar
 * items, Tab Context Menu items, Toolbar Undo item, and Workspace Context Menu
 * items, delegating all tab/split/exclusion invariants to `engine` and `store`.
 */

import {
  MIN_ARCHIVE_AFTER_MS,
  WORKSPACE_DURATION_PRESETS,
  formatDurationInput,
  formatDurationShort,
  parseDuration,
  safeIconUrl,
} from "./ArchiveLogic.mjs";

const BADGE_ICON_TIME = "chrome://browser/skin/zen-icons/selectable/time.svg";
const BADGE_ICON_INBOX = "chrome://browser/skin/zen-icons/selectable/inbox.svg";

/**
 * Installs commands/keys, menubar items, tab context menu, toolbar undo item,
 * and workspace context menu for a browser window.
 *
 * @param {{
 *   window: Window,
 *   document: Document,
 *   store: object,
 *   engine: object,
 *   showArchivedTabs: () => Promise<void>,
 *   openArchivedForSpace: (workspaceId: string) => Promise<void>,
 *   onCleanup: (fn: () => void) => void,
 *   Services?: object,
 * }} deps
 */
export function createWindowMenus(deps) {
  const { window, document, store, engine, showArchivedTabs, openArchivedForSpace, onCleanup } =
    deps;
  const Services = deps.Services ?? window.Services ?? globalThis.Services;
  const gBrowser = window.gBrowser;
  const { el, setMenuChecked } = engine;

  function syncUndoArchiveMenuItem(item) {
    const batch = engine.getLastArchivedForActiveSpace();
    item.disabled = !batch.length;
    document.l10n?.setAttributes(item, "zen-tab-archive-context-undo", {
      tabCount: Math.max(1, batch.length),
    });
  }

  function setupCommandsAndKeys() {
    document.getElementById("zen-tab-archive-commandset")?.remove();
    document.getElementById("zen-tab-archive-keyset")?.remove();
    const commands = el("commandset", { id: "zen-tab-archive-commandset" }, [
      el("command", { id: "cmd_zenTabArchive", oncommand: () => engine.archiveSelectedTabs() }),
      el("command", {
        id: "cmd_zenTabArchiveUndo",
        oncommand: () => engine.reopenLastArchivedTab(),
      }),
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
      if (!store.entries.length) {
        popup.append(
          el("menuitem", { "data-l10n-id": "zen-tab-archive-menubar-empty", disabled: true })
        );
        return;
      }
      for (const entry of store.entries.slice(0, 25)) {
        const item = el("menuitem", {
          class: "menuitem-iconic",
          label: entry.title || entry.url,
          acceltext: engine.relativeAgeText(entry.archivedAt),
          image: safeIconUrl(entry.icon, entry.url),
        });
        item.addEventListener("command", () => {
          engine.restoreEntryWithPeers(entry, { splitView: true, select: true });
        });
        popup.append(item);
      }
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

    const rawContextTabs = () =>
      window.TabContextMenu?.contextTabs ?? [
        window.TabContextMenu?.contextTab ?? gBrowser.selectedTab,
      ];

    const contextTabs = () => rawContextTabs().filter(engine.canManualArchive);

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
      const excludableTabs = engine
        .expandTabsWithSplitPeers(tabs)
        .filter(engine.canExcludeTabFromAutoArchive);
      const singleTargetTab =
        tabs.length === 1 && engine.canExcludeTabFromAutoArchive(tabs[0]) ? tabs[0] : null;
      excludeMenu.hidden = !excludableTabs.length;
      if (excludableTabs.length) {
        const allTabExcluded = excludableTabs.every(engine.isTabManuallyExcluded);
        document.l10n?.setAttributes(excludeTabItem, "zen-tab-archive-exclude-tab", {
          tabCount: excludableTabs.length,
        });
        setMenuChecked(excludeTabItem, allTabExcluded);
        if (singleTargetTab) {
          engine.syncUrlDomainExclusionItems(
            engine.getTabUrlForExclusion(singleTargetTab),
            excludeUrlItem,
            excludeDomainItem
          );
        } else {
          excludeUrlItem.hidden = true;
          excludeDomainItem.hidden = true;
        }
      }

      const rawTabs = rawContextTabs();
      const glanceLockedTabs = !tabs.length
        ? rawTabs.filter(tab => engine.isGlanceParentTab?.(tab))
        : [];
      if (!tabs.length) {
        if (glanceLockedTabs.length) {
          item.hidden = false;
          item.disabled = true;
          document.l10n?.setAttributes(item, "zen-tab-archive-context-menu", {
            tabCount: glanceLockedTabs.length,
          });
        } else {
          item.hidden = true;
          item.disabled = false;
        }
        clearBadge(item);
        splitItem.hidden = true;
        clearBadge(splitItem);
        return;
      }
      item.hidden = false;
      item.disabled = false;
      document.l10n?.setAttributes(item, "zen-tab-archive-context-menu", {
        tabCount: tabs.length,
      });

      const splitTabs = tabs.length === 1 ? engine.getLiveSplitGroupTabs(tabs[0]) : [];
      const showSplit = splitTabs.length >= 2;
      splitItem.hidden = !showSplit;

      const remaining = tabs.length === 1 ? engine.getTabAutoArchiveRemainingMs(tabs[0]) : null;
      const isPendingConfirmation = remaining === 0 && store.shouldAskBeforeArchive();
      const badgeValue =
        remaining !== null
          ? (engine.formatDuration?.(remaining) ?? formatDurationShort(remaining)) ||
            (isPendingConfirmation ? pendingBadgeLabel : soonBadgeLabel)
          : null;

      if (showSplit) {
        document.l10n?.setAttributes(splitItem, "zen-tab-archive-context-split", {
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
        engine.archiveTabs(tabs, { reason: "manual", showToast: true });
      }
    });

    splitItem.addEventListener("command", () => {
      const tabs = contextTabs();
      const splitTabs = tabs.length ? engine.getLiveSplitGroupTabs(tabs[0]) : [];
      if (splitTabs.length >= 2) {
        engine.archiveTabs(splitTabs, { reason: "manual", showToast: true });
      }
    });

    excludeTabItem.addEventListener("command", () => {
      engine.setTabsExcluded(contextTabs(), undefined, { showFeedback: true });
    });

    excludeUrlItem.addEventListener("command", () => {
      const tabs = contextTabs().filter(engine.canExcludeTabFromAutoArchive);
      if (tabs.length !== 1) {
        return;
      }
      engine.toggleUrlExclusion(engine.getTabUrlForExclusion(tabs[0]));
    });

    excludeDomainItem.addEventListener("command", () => {
      const tabs = contextTabs().filter(engine.canExcludeTabFromAutoArchive);
      if (tabs.length !== 1) {
        return;
      }
      engine.toggleDomainExclusion(engine.getTabUrlForExclusion(tabs[0]));
    });

    onCleanup(() => {
      contextMenu.removeEventListener("popupshowing", onPopupShowing);
      item.remove();
      splitItem.remove();
      excludeMenu.remove();
      undoItem.remove();
    });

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
      contextWorkspaceId = target?.getAttribute("zen-workspace-id") || engine.getActiveWorkspaceId();
      menu.hidden = !contextWorkspaceId;
    };

    workspaceMenu.addEventListener("popupshowing", onWorkspaceMenuShowing);

    onCleanup(() => {
      workspaceMenu.removeEventListener("popupshowing", onWorkspaceMenuShowing);
      menu.remove();
    });

    const promptCustomDuration = async wsId => {
      const current = store.getWorkspaceSetting(wsId);
      const [title, message] = await document.l10n.formatValues([
        "zen-tab-archive-workspace-custom-title",
        "zen-tab-archive-workspace-custom-prompt",
      ]);
      const input = {
        value:
          current.mode === "custom"
            ? current.archiveAfter
            : formatDurationInput(store.getThresholdMs()) || "12h",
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
        engine.toast("zen-tab-archive-toast-invalid-duration", { timeout: 4000 });
        return;
      }
      await store
        .setWorkspaceSetting(wsId, { mode: "custom", archiveAfter: raw })
        .catch(engine.saveFailed);
    };

    subpopup.addEventListener("popupshowing", event => {
      if (event.target !== subpopup) {
        return;
      }
      const wsId = contextWorkspaceId || engine.getActiveWorkspaceId();
      if (!wsId) {
        return;
      }
      const setting = store.getWorkspaceSetting(wsId);
      const globalEnabled = store.isAutoArchiveEnabled();
      const globalDuration =
        (engine.formatDuration?.(store.getThresholdMs()) ??
          formatDurationShort(store.getThresholdMs())) ||
        "12h";
      const activeCustom =
        setting.mode === "custom" ? (setting.archiveAfter || "").trim().toLowerCase() : "";
      const isCustomNonPreset =
        setting.mode === "custom" && !WORKSPACE_DURATION_PRESETS.includes(activeCustom);

      const nodes = [];

      nodes.push(
        el("menuitem", {
          type: "radio",
          name: "zen-tab-archive-ws-policy",
          checked: setting.mode === "default",
          disabled: !globalEnabled,
          "data-l10n-id": globalEnabled
            ? "zen-tab-archive-workspace-default"
            : "zen-tab-archive-workspace-default-off",
          "data-l10n-args": globalEnabled ? JSON.stringify({ duration: globalDuration }) : undefined,
          oncommand: () =>
            store.setWorkspaceSetting(wsId, { mode: "default" }).catch(engine.saveFailed),
        }),
        el("menuitem", {
          type: "radio",
          name: "zen-tab-archive-ws-policy",
          checked: setting.mode === "disabled",
          disabled: !globalEnabled,
          "data-l10n-id": "zen-tab-archive-workspace-disabled",
          oncommand: () =>
            store.setWorkspaceSetting(wsId, { mode: "disabled" }).catch(engine.saveFailed),
        }),
        el("menuseparator")
      );

      for (const preset of WORKSPACE_DURATION_PRESETS) {
        const presetMs = parseDuration(preset);
        const presetLabel =
          (presetMs
            ? engine.formatDuration?.(presetMs, { unitDisplay: "long" }) ??
              formatDurationShort(presetMs)
            : null) || preset;
        nodes.push(
          el("menuitem", {
            type: "radio",
            name: "zen-tab-archive-ws-policy",
            checked: setting.mode === "custom" && activeCustom === preset,
            disabled: !globalEnabled,
            label: presetLabel,
            oncommand: () =>
              store
                .setWorkspaceSetting(wsId, { mode: "custom", archiveAfter: preset })
                .catch(engine.saveFailed),
          })
        );
      }

      const customDurationLabel = isCustomNonPreset
        ? (parseDuration(setting.archiveAfter)
            ? engine.formatDuration?.(parseDuration(setting.archiveAfter)) ??
              formatDurationShort(parseDuration(setting.archiveAfter))
            : null) || setting.archiveAfter
        : undefined;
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
            ? JSON.stringify({ duration: customDurationLabel })
            : undefined,
          oncommand: () => promptCustomDuration(wsId),
        }),
        el("menuseparator"),
        el("menuitem", {
          class: "sine-cmi-icon",
          "data-l10n-id": "zen-tab-archive-workspace-sweep",
          oncommand: async () => {
            const count = await store.runAutoArchiveSweep({ force: true, workspaceId: wsId });
            if (!count) {
              engine.toast("zen-tab-archive-toast-none-inactive", { timeout: 3000 });
            }
          },
        }),
        el("menuitem", {
          class: "sine-cmi-icon",
          "data-l10n-id": "zen-tab-archive-workspace-archive-all",
          oncommand: () => engine.archiveAllUnpinnedInSpace(wsId),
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

  return {
    setupCommandsAndKeys,
    setupMenubar,
    setupTabContextMenu,
    setupWorkspaceContextMenu,
  };
}
