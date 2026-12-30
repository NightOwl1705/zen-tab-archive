/* Zen Tab Archive: Zen Library "Archived Tabs" section (Layer 4).
 *
 * Encapsulates the Lit custom element (`ZenTabArchiveLibrarySection`), its
 * per-window hot-reload bridge (surviving non-redefinable CustomElementRegistry
 * across Sine live reloads), pagination, filtering, row actions, and registration.
 */

import { getSplitGroupPeers, safeIconUrl } from "./ArchiveLogic.mjs";

const SECTION_ID = "archived";

/**
 * Sets up the Zen Library "Archived Tabs" section controller for a browser window.
 * `loadZenLibrary` and `loadLibraryModules` must execute in the window realm so
 * Lit & ZenLibrary resolve against the window's CustomElementRegistry.
 *
 * @param {{
 *   window: Window,
 *   document: Document,
 *   store: object,
 *   engine: object,
 *   onCleanup: (fn: () => void) => void,
 *   isTornDown: () => boolean,
 *   loadZenLibrary: () => Promise<object|null>,
 *   loadLibraryModules: () => Promise<{
 *     html: Function,
 *     repeat: Function,
 *     ZenLibrarySearchSection: Function,
 *     PAGE_SIZE?: number,
 *     MS_PER_DAY?: number,
 *     whenFilterGroup?: Function,
 *   }|null>,
 *   Services?: object,
 *   Cc?: object,
 *   Ci?: object,
 * }} deps
 */
export function createLibraryController(deps) {
  const {
    window,
    document,
    store,
    engine,
    onCleanup,
    isTornDown,
    loadZenLibrary,
    loadLibraryModules,
  } = deps;

  const Services = deps.Services ?? window.Services ?? globalThis.Services;
  const Cc = deps.Cc ?? window.Cc ?? globalThis.Cc;
  const Ci = deps.Ci ?? window.Ci ?? globalThis.Ci;
  const PREF = store.prefBranch;

  // Live bridge so a previously defined `zen-tab-archive-library-section` custom
  // element always delegates to the active module instance after Sine reloads.
  const bridgeInstance = { store, engine };
  window.__zenTabArchiveLibraryBridge = bridgeInstance;
  onCleanup(() => {
    if (window.__zenTabArchiveLibraryBridge === bridgeInstance) {
      delete window.__zenTabArchiveLibraryBridge;
    }
  });

  let librarySectionClassPromise = null;

  async function loadZenLibrarySectionClass() {
    const mods = await loadLibraryModules();
    if (!mods) {
      return null;
    }
    const { html, repeat, ZenLibrarySearchSection, PAGE_SIZE, MS_PER_DAY, whenFilterGroup } = mods;

    const pageSize = Number.isFinite(PAGE_SIZE) && PAGE_SIZE > 0 ? PAGE_SIZE : 100;
    const msPerDay = Number.isFinite(MS_PER_DAY) && MS_PER_DAY > 0 ? MS_PER_DAY : 86_400_000;
    const BULK_RESTORE_CONFIRM_THRESHOLD = 15;

    const live = () => window.__zenTabArchiveLibraryBridge || bridgeInstance;
    const groupKeyOf = ts => {
      const d = live().engine.startOfDay(ts);
      return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    };

    async function confirmClearArchived(count, filtered) {
      const [title, message, accept] = await document.l10n.formatValues([
        {
          id: filtered
            ? "zen-tab-archive-clear-matching-prompt-title"
            : "zen-tab-archive-clear-all-prompt-title",
        },
        {
          id: filtered
            ? "zen-tab-archive-clear-matching-prompt-message"
            : "zen-tab-archive-clear-all-prompt-message",
          args: { tabCount: count },
        },
        { id: "zen-tab-archive-clear-prompt-accept" },
      ]);
      const flags = accept
        ? Services.prompt.BUTTON_POS_0 * Services.prompt.BUTTON_TITLE_IS_STRING +
          Services.prompt.BUTTON_POS_1 * Services.prompt.BUTTON_TITLE_CANCEL
        : Services.prompt.STD_OK_CANCEL_BUTTONS;
      const pressed = Services.prompt.confirmEx(
        window,
        title ?? "",
        message ?? "",
        flags,
        accept ?? null,
        null,
        null,
        null,
        {}
      );
      return pressed === 0;
    }

    async function bulkRestoreArchived(targetEntries) {
      const { store: activeStore, engine: activeEngine } = live();
      const ids = targetEntries.map(entry => entry.id);
      if (!ids.length) {
        return;
      }
      try {
        const restored = await activeStore.restore(ids, {
          window,
          select: false,
          keepLibraryOpen: true,
        });
        if (restored?.length) {
          activeEngine.toast("zen-tab-archive-toast-restored", {
            l10nArgs: { tabCount: restored.length },
            timeout: 4000,
          });
        }
      } catch (e) {
        console.error("Zen Tab Archive: bulk restore failed", e);
        activeEngine.toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 });
      }
    }

    class ZenTabArchiveLibrarySection extends ZenLibrarySearchSection {
      static properties = {
        _confirmGroupKey: { type: String, state: true },
      };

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
        const { store: activeStore, engine: activeEngine } = live();
        const items = [
          {
            l10nId: "zen-tab-archive-library-sweep-now",
            command: async () => {
              const count = await activeStore.runAutoArchiveSweep({ force: true });
              if (!count) {
                activeEngine.toast("zen-tab-archive-toast-none-inactive", { timeout: 3000 });
              }
            },
          },
        ];
        const section = document.querySelector("zen-tab-archive-library-section");
        const isShowing = section?.hasAttribute("showing") ?? false;
        const filtered = isShowing && (section?.hasActiveFilters?.() ?? false);
        const targetEntries = filtered ? section.getVisibleEntries() : activeStore.entries;

        if (targetEntries.length) {
          items.push({
            l10nId: filtered
              ? "zen-tab-archive-library-restore-matching"
              : "zen-tab-archive-library-restore-all",
            separatorBefore: true,
            command: () => bulkRestoreArchived(targetEntries),
          });
          items.push({
            l10nId: filtered
              ? "zen-tab-archive-library-clear-matching"
              : "zen-tab-archive-library-clear-all",
            command: async () => {
              if (!(await confirmClearArchived(targetEntries.length, filtered))) {
                return;
              }
              const ids = targetEntries.map(entry => entry.id);
              const removed = await (
                filtered ? activeStore.remove(ids) : activeStore.clear()
              ).catch(() => {
                activeEngine.saveFailed();
                return [];
              });
              if (!removed.length) {
                return;
              }
              activeEngine.toast("zen-tab-archive-toast-cleared", {
                l10nArgs: { tabCount: removed.length },
                timeout: 5000,
                button: {
                  id: "zen-tab-archive-toast-undo-clear",
                  labelId: "zen-tab-archive-toast-undo",
                  command: () => activeStore.add(removed),
                },
              });
            },
          });
        }
        return items;
      }

      #observer = {
        observe: () => {
          this.#resetBulkConfirm();
          if (
            this.library?.activeTab === SECTION_ID &&
            window.customElements.get("zen-library")?.isLibraryOpen
          ) {
            this.requestUpdate();
          }
        },
      };
      #pageSize = pageSize;
      #visibleLimit = pageSize;
      #totalVisibleCount = 0;
      #lastFilterSignature = "";
      #confirmTimer = null;
      #stickyRaf = 0;
      #bgObserver = null;
      #menu = null;
      #menuEntry = null;
      #menuRow = null;
      #pendingMenuReopen = null;

      constructor() {
        super();
        this._confirmGroupKey = "";
      }

      #syncThemeBackground() {
        const bgEl = document.getElementById("zen-browser-background");
        if (!bgEl) {
          return;
        }
        const computed = window.getComputedStyle(bgEl);
        const bg =
          bgEl.style.getPropertyValue("--zen-main-browser-background").trim() ||
          computed.getPropertyValue("--zen-main-browser-background").trim();
        if (bg) {
          this.style.setProperty("--zen-tab-archive-library-bg", bg);
        } else {
          this.style.removeProperty("--zen-tab-archive-library-bg");
        }
        const opacity =
          bgEl.style.getPropertyValue("--zen-background-opacity").trim() ||
          computed.getPropertyValue("--zen-background-opacity").trim();
        if (opacity) {
          this.style.setProperty("--zen-tab-archive-library-bg-opacity", opacity);
        } else {
          this.style.removeProperty("--zen-tab-archive-library-bg-opacity");
        }
      }

      #syncStickyHeaders() {
        const results = this.querySelector(".zen-library-search-results");
        if (!results) {
          return;
        }
        const rect = results.getBoundingClientRect();
        const bgRect = document.getElementById("zen-browser-background")?.getBoundingClientRect();
        const offsetX = (bgRect?.left ?? 0) - rect.left;
        const offsetY = (bgRect?.top ?? 0) - (rect.top + results.clientTop);
        this.style.setProperty("--zen-tab-archive-sticky-x", `${Math.round(offsetX)}px`);
        this.style.setProperty("--zen-tab-archive-sticky-y", `${Math.round(offsetY)}px`);
        const scrolled = results.scrollTop > 0;
        const threshold = rect.top + results.clientTop + 2;
        for (const header of results.querySelectorAll(".zen-tab-archive-group-header")) {
          const stuck = scrolled && header.getBoundingClientRect().top <= threshold;
          header.toggleAttribute("stuck", stuck);
        }
      }

      #scheduleStickySync() {
        if (this.#stickyRaf) {
          return;
        }
        this.#stickyRaf = window.requestAnimationFrame(() => {
          this.#stickyRaf = 0;
          this.#syncStickyHeaders();
        });
      }

      #resetPagination() {
        this.#visibleLimit = this.#pageSize;
        this.querySelector(".zen-library-search-results")?.scrollTo?.({ top: 0 });
        this.#scheduleStickySync();
      }

      #resetBulkConfirm() {
        if (this.#confirmTimer) {
          window.clearTimeout(this.#confirmTimer);
          this.#confirmTimer = null;
        }
        if (this._confirmGroupKey) {
          this._confirmGroupKey = "";
        }
      }

      connectedCallback() {
        super.connectedCallback();
        Services.obs.addObserver(this.#observer, live().store.changedTopic);
        this.#syncThemeBackground();
        const bgEl = document.getElementById("zen-browser-background");
        if (bgEl && typeof window.MutationObserver === "function") {
          this.#bgObserver = new window.MutationObserver(() => this.#syncThemeBackground());
          this.#bgObserver.observe(bgEl, { attributes: true, attributeFilter: ["style"] });
        }
      }

      disconnectedCallback() {
        super.disconnectedCallback();
        Services.obs.removeObserver(this.#observer, live().store.changedTopic);
        if (this.#stickyRaf) {
          window.cancelAnimationFrame(this.#stickyRaf);
          this.#stickyRaf = 0;
        }
        this.#bgObserver?.disconnect();
        this.#bgObserver = null;
        this.#resetBulkConfirm();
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
        this.#syncThemeBackground();
        this.requestUpdate();
      }

      firstUpdated(changedProperties) {
        super.firstUpdated?.(changedProperties);
        this.applyPendingSpaceFilter();
        this.querySelector(".zen-library-search-results")?.addEventListener(
          "scroll",
          () => this.#scheduleStickySync(),
          { passive: true }
        );
      }

      updated(changedProperties) {
        super.updated?.(changedProperties);
        this.#scheduleStickySync();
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
        this.#resetBulkConfirm();
        this.#visibleLimit = this.#pageSize;
      }

      onHidden() {
        super.onHidden?.();
        Services.prefs.clearUserPref(PREF + "library-active");
        this.#resetBulkConfirm();
        this.#visibleLimit = this.#pageSize;
      }

      onSearchChanged() {
        super.onSearchChanged?.();
        this.#resetBulkConfirm();
        this.#resetPagination();
      }

      onFiltersChanged() {
        super.onFiltersChanged?.();
        this.#resetBulkConfirm();
        this.#resetPagination();
      }

      onListScrolledToEnd() {
        if (this.#visibleLimit < this.#totalVisibleCount) {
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

      renderTopButton() {
        if (!this.filterGroups.length) {
          return null;
        }
        this.#pruneStaleSpaceFilters();
        const activeCount = this.activeFilters.size;
        return html`
          <button
            class="zen-library-filter-button"
            ?data-has-filters=${activeCount > 0}
            @click=${() => {
              this.filtersOpen = true;
            }}
          >
            <img
              src="chrome://browser/skin/zen-icons/circle-bars-filter.svg"
              draggable="false"
              alt=""
            />
            <span data-l10n-id="library-filter-button"></span>
            ${
              activeCount > 0
                ? html`<span class="zen-tab-archive-filter-badge">${activeCount}</span>`
                : ""
            }
          </button>
        `;
      }

      get filterGroups() {
        const groups = [];
        const list = live().engine.spaces();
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
        if (typeof whenFilterGroup === "function") {
          groups.push(whenFilterGroup("zen-tab-archive-library-filter-when"));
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

      #pruneStaleSpaceFilters(list = live().engine.spaces()) {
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
        const activeEngine = live().engine;
        const wsId = activeEngine.getPendingSpaceFilter();
        if (!wsId) {
          return;
        }
        activeEngine.setPendingSpaceFilter(null);
        this.filterBySpace(wsId);
      }

      filterBySpace(workspaceId) {
        if (!workspaceId) {
          return;
        }
        const list = live().engine.spaces();
        for (const key of [...this.activeFilters]) {
          if (key.startsWith("space:")) {
            this.activeFilters.delete(key);
          }
        }
        if (list.length > 1 && list.some(space => space.uuid === workspaceId)) {
          this.activeFilters.add(`space:${workspaceId}`);
        }
        this.#resetBulkConfirm();
        this.#resetPagination();
        this.requestUpdate();
      }

      #removeFilter(key) {
        if (!this.activeFilters.delete(key)) {
          return;
        }
        this.#resetBulkConfirm();
        this.#resetPagination();
        this.requestUpdate();
      }

      #clearAllFilters() {
        if (!this.activeFilters.size) {
          return;
        }
        this.activeFilters.clear();
        this.#resetBulkConfirm();
        this.#resetPagination();
        this.requestUpdate();
      }

      #activeFilterChips(list) {
        if (!this.activeFilters.size) {
          return [];
        }
        const byId = new Map(list.map(space => [space.uuid, space]));
        const chips = [];
        for (const key of this.activeFilters) {
          if (key.startsWith("space:")) {
            const space = byId.get(key.slice(6));
            if (space) {
              const icon = space.icon && !space.icon.includes("/") ? `${space.icon} ` : "";
              chips.push({ key, label: `${icon}${space.name}` });
            }
          } else if (key === "when:today" || key === "when:week" || key === "when:month") {
            chips.push({ key, l10nId: `library-filter-${key.slice(5)}` });
          } else if (key === "reason:auto") {
            chips.push({ key, l10nId: "zen-tab-archive-library-filter-auto" });
          } else if (key === "reason:manual") {
            chips.push({ key, l10nId: "zen-tab-archive-library-filter-manual" });
          }
        }
        return chips;
      }

      hasActiveFilters() {
        this.#pruneStaleSpaceFilters();
        return Boolean(this.searchQuery?.trim()) || this.activeFilters.size > 0;
      }

      getVisibleEntries() {
        return this.#entries(live().engine.spaces());
      }

      #entries(list) {
        this.#pruneStaleSpaceFilters(list);
        const { store: activeStore, engine: activeEngine } = live();
        const query = (this.searchQuery ?? "").trim().toLowerCase();
        const spaceFilter = list
          .filter(space => this.isFilterActive("space", space.uuid))
          .map(space => space.uuid);
        const reasonFilter = ["auto", "manual"].filter(r => this.isFilterActive("reason", r));
        const whenDays = this.activeWhenDays;
        const minArchivedAt =
          whenDays === 1
            ? activeEngine.startOfDay(Date.now()).getTime()
            : whenDays
              ? Date.now() - whenDays * msPerDay
              : 0;

        return activeStore.entries.filter(entry => {
          if (query && !`${entry.title ?? ""} ${entry.url}`.toLowerCase().includes(query)) {
            return false;
          }
          if (spaceFilter.length && !spaceFilter.includes(entry.workspaceId)) {
            return false;
          }
          if (reasonFilter.length && !reasonFilter.includes(entry.reason || "auto")) {
            return false;
          }
          if (minArchivedAt && (entry.archivedAt || 0) < minArchivedAt) {
            return false;
          }
          return true;
        });
      }

      // --- Row Actions -------------------------------------------------------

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
        const { store: activeStore, engine: activeEngine } = live();
        const resolvedWorkspace =
          targetWorkspaceId || (currentSpace ? activeEngine.getActiveWorkspaceId() || null : null);
        const select = background ? false : activeStore.shouldSelectOnRestore();
        activeEngine.restoreEntryWithPeers(entry, {
          splitView,
          select,
          targetWorkspaceId: resolvedWorkspace,
          keepLibraryOpen: background || !select,
          removeEntry,
        });
      }

      async #remove(entry) {
        const { store: activeStore, engine: activeEngine } = live();
        const [removed] = await activeStore.remove([entry.id]).catch(() => {
          activeEngine.saveFailed();
          return [];
        });
        if (!removed) {
          return;
        }
        activeEngine.toast("zen-tab-archive-toast-removed", {
          timeout: 4000,
          button: {
            id: "zen-tab-archive-toast-undo-remove",
            labelId: "zen-tab-archive-toast-undo",
            command: () => activeStore.add([removed]),
          },
        });
      }

      #copy(entry) {
        Cc["@mozilla.org/widget/clipboardhelper;1"]
          .getService(Ci.nsIClipboardHelper)
          .copyString(entry.url);
      }

      // --- Context Menu ------------------------------------------------------

      #buildMenu() {
        const el = (...args) => live().engine.el(...args);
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
          const { store: activeStore, engine: activeEngine } = live();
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
              this.#restore(entry, { removeEntry: !activeStore.shouldRemoveOnRestore() });
              break;
            case "copy":
              this.#copy(entry);
              break;
            case "exclude-url":
              activeEngine.toggleUrlExclusion(entry.url);
              break;
            case "exclude-domain":
              activeEngine.toggleDomainExclusion(entry.url);
              break;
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
        const { store: activeStore, engine: activeEngine } = live();
        this.#menuRow?.removeAttribute("menu-open");
        this.#menuEntry = entry;
        this.#menuRow = row;
        row.setAttribute("menu-open", "true");

        const splitPeers = getSplitGroupPeers(activeStore.entries, entry);
        const splitItem = this.#menu.querySelector('[data-action="restore-split"]');
        if (splitItem) {
          splitItem.hidden = splitPeers.length < 2;
          if (!splitItem.hidden) {
            document.l10n?.setAttributes(splitItem, "zen-tab-archive-row-menu-restore-split", {
              tabCount: splitPeers.length,
            });
          }
        }

        const activeSpace = activeEngine.getActiveWorkspaceId();
        const currentSpaceItem = this.#menu.querySelector('[data-action="current-space"]');
        if (currentSpaceItem) {
          currentSpaceItem.hidden =
            !activeSpace || !entry.workspaceId || entry.workspaceId === activeSpace;
        }

        const spaceMenu = this.#menu.querySelector('[data-action="restore-to-space"]');
        const spacePopup = spaceMenu?.querySelector("menupopup");
        const allSpaces = activeEngine.spaces();
        if (spaceMenu && spacePopup) {
          spaceMenu.hidden = allSpaces.length < 2;
          if (!spaceMenu.hidden) {
            spacePopup.replaceChildren(
              ...allSpaces.map(space => {
                const icon = space.icon && !space.icon.includes("/") ? `${space.icon} ` : "";
                return activeEngine.el("menuitem", {
                  label: `${icon}${space.name}`,
                  "data-space-id": space.uuid,
                });
              })
            );
          }
        }

        const altClearItem = this.#menu.querySelector('[data-action="restore-alt-clear"]');
        if (altClearItem) {
          document.l10n?.setAttributes(
            altClearItem,
            activeStore.shouldRemoveOnRestore()
              ? "zen-tab-archive-row-menu-restore-keep"
              : "zen-tab-archive-row-menu-restore-remove"
          );
        }

        const excludeMenu = this.#menu.querySelector('[data-action="exclude-menu"]');
        if (excludeMenu) {
          const { urlState, domainState } = activeEngine.syncUrlDomainExclusionItems(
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

      // --- Rendering ---------------------------------------------------------

      #rowAction(name, icon, run) {
        const zenIcons = live().engine.zenIcons;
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
            <img class="toolbarbutton-icon" src=${`${zenIcons}${icon}.svg`} alt="" />
          </toolbarbutton>
        `;
      }

      #renderEntry(entry, space, splitCount = 0) {
        const activeEngine = live().engine;
        const spaceIcon = space?.icon && !space.icon.includes("/") ? `${space.icon} ` : "";
        const sep = html`<span class="zen-tab-archive-sep">·</span>`;
        const rowTooltip =
          entry.title && entry.title !== entry.url
            ? `${entry.title}\n${entry.url}`
            : entry.url || entry.title || "";
        return html`
          <div
            class="zen-library-row zen-tab-archive-row"
            draggable="true"
            tabindex="0"
            role="button"
            aria-label=${entry.title || entry.url}
            title=${rowTooltip}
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
                  const fallback = `${activeEngine.zenIcons}selectable/globe.svg`;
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
                <span class="zen-tab-archive-when">${activeEngine.fmt.time.format(entry.archivedAt)}</span>${sep}
                <span class="zen-tab-archive-host">${activeEngine.hostOf(entry.url)}</span>
                <span class="zen-tab-archive-age">${activeEngine.relativeAgeText(entry.archivedAt)}</span>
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
              live().store.entries.length
                ? "zen-tab-archive-library-no-results"
                : "zen-tab-archive-library-empty"
            }
          ></div>
        `;
      }

      #renderActiveFilters(list) {
        const chips = this.#activeFilterChips(list);
        if (!chips.length) {
          return "";
        }
        return html`
          <div class="zen-tab-archive-active-filters">
            ${chips.map(
              chip => html`
                <button
                  type="button"
                  class="zen-tab-archive-active-chip"
                  @click=${() => this.#removeFilter(chip.key)}
                >
                  ${
                    chip.l10nId
                      ? html`<span data-l10n-id=${chip.l10nId}></span>`
                      : html`<span>${chip.label}</span>`
                  }
                  <span class="zen-tab-archive-active-chip-close" aria-hidden="true">×</span>
                </button>
              `
            )}
            ${
              chips.length > 1
                ? html`
                    <button
                      type="button"
                      class="zen-tab-archive-active-clear"
                      data-l10n-id="zen-tab-archive-library-filter-clear"
                      @click=${() => this.#clearAllFilters()}
                    ></button>
                  `
                : ""
            }
          </div>
        `;
      }

      renderItems() {
        const { store: activeStore, engine: activeEngine } = live();
        const list = activeEngine.spaces();
        const byId = new Map(list.map(space => [space.uuid, space]));
        const filterSignature = `${(this.searchQuery ?? "").trim().toLowerCase()}|${[...this.activeFilters].sort().join(",")}`;
        if (filterSignature !== this.#lastFilterSignature) {
          this.#lastFilterSignature = filterSignature;
          this.#visibleLimit = this.#pageSize;
        }
        const allEntries = this.#entries(list);
        this.#totalVisibleCount = allEntries.length;
        const activeFiltersBar = this.#renderActiveFilters(list);
        if (!allEntries.length) {
          return html`${activeFiltersBar}${this.#renderEmpty()}`;
        }
        const splitCounts = new Map();
        for (const entry of activeStore.entries) {
          if (entry.splitGroupId) {
            splitCounts.set(entry.splitGroupId, (splitCounts.get(entry.splitGroupId) || 0) + 1);
          }
        }
        const fullGroupEntries = new Map();
        for (const entry of allEntries) {
          const key = groupKeyOf(entry.archivedAt);
          let bucket = fullGroupEntries.get(key);
          if (!bucket) {
            bucket = [];
            fullGroupEntries.set(key, bucket);
          }
          bucket.push(entry);
        }
        const entries = allEntries.slice(0, this.#visibleLimit);
        const groups = new Map();
        for (const entry of entries) {
          const key = groupKeyOf(entry.archivedAt);
          if (!groups.has(key)) {
            groups.set(key, {
              title: activeEngine.archivedDayTitle(entry.archivedAt),
              entries: [],
            });
          }
          groups.get(key).entries.push(entry);
        }
        return html`
          ${activeFiltersBar}
          ${repeat(
            [...groups],
            ([key]) => key,
            ([key, group]) => {
              const confirming = this._confirmGroupKey === key;
              const restoreTargets = fullGroupEntries.get(key) || group.entries;
              return html`
                <div class="zen-library-group">
                  <div class="zen-tab-archive-group-header">
                    <h3>${group.title}</h3>
                    ${
                      restoreTargets.length > 1
                        ? html`
                            <button
                              type="button"
                              class="zen-tab-archive-group-restore"
                              ?data-confirm=${confirming}
                              @click=${() => this.#onGroupRestoreClick(key, restoreTargets)}
                            >
                              <img src=${`${activeEngine.zenIcons}u-turn-to-left.svg`} alt="" />
                              <span
                                data-l10n-id=${
                                  confirming
                                    ? "zen-tab-archive-library-group-confirm"
                                    : "zen-tab-archive-library-group-restore"
                                }
                                data-l10n-args=${JSON.stringify({ tabCount: restoreTargets.length })}
                              ></span>
                            </button>
                          `
                        : ""
                    }
                  </div>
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
              `;
            }
          )}
        `;
      }

      async #onGroupRestoreClick(groupKey, entries) {
        if (!entries.length) {
          return;
        }
        if (entries.length >= BULK_RESTORE_CONFIRM_THRESHOLD && this._confirmGroupKey !== groupKey) {
          this._confirmGroupKey = groupKey;
          if (this.#confirmTimer) {
            window.clearTimeout(this.#confirmTimer);
          }
          this.#confirmTimer = window.setTimeout(() => {
            this.#confirmTimer = null;
            this._confirmGroupKey = "";
          }, 4000);
          return;
        }
        this.#resetBulkConfirm();
        await bulkRestoreArchived(entries);
      }
    }

    if (isTornDown()) {
      return null;
    }
    if (!window.customElements.get("zen-tab-archive-library-section")) {
      window.customElements.define("zen-tab-archive-library-section", ZenTabArchiveLibrarySection);
    }
    return (
      window.customElements.get("zen-tab-archive-library-section") || ZenTabArchiveLibrarySection
    );
  }

  function removeZenLibrarySection() {
    const Library = window.customElements.get("zen-library");
    const library = document.querySelector("zen-library");
    if (!library?.zenLibrarySections?.[SECTION_ID]) {
      return;
    }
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

  // WORKAROUND: Persist "Archived Tabs" as the active Zen Library tab across restarts.
  //
  // Upstream Zen keeps <html:zen-library hidden="true"> un-upgraded in browser.xhtml
  // and lazy-loads ZenLibrary.mjs on first open. When customElements.define("zen-library")
  // runs, ZenLibrary.constructor() synchronously evaluates `lastTab in this.zenLibrarySections`
  // (before `whenDefined("zen-library")` can inject our section), falls back to "history",
  // and overwrites `zen.library.last-tab` via the `activeTab` setter.
  //
  // Rather than eager-loading ZenLibrary.mjs at startup or monkey-patching
  // customElements.define, we track our active state in `zen.tab-archive.library-active`,
  // keep it synced with `zen.library.last-tab` (ignoring foreign constructor fallback writes
  // from newly opened windows), and detect explicit Ctrl+H (`Browser:ShowAllHistory` /
  // `key_gotoHistory`) before upgrade so we never hijack an intentional History open.
  //
  // Safe to remove once upstream ZenLibrary.constructor() stops overwriting
  // `zen.library.last-tab` for unregistered sections or exposes a pre-upgrade section hook.
  let lastTabObserver = null;
  let explicitHistoryCommand = false;
  let preInitCommandListener = null;

  function removePreInitCommandListener() {
    if (!preInitCommandListener) {
      return;
    }
    try {
      window.removeEventListener?.("command", preInitCommandListener, { capture: true });
    } catch {}
    preInitCommandListener = null;
  }

  function ensureLastTabPrefObserver(library) {
    if (lastTabObserver || isTornDown() || typeof Services?.prefs?.addObserver !== "function") {
      return;
    }
    lastTabObserver = {
      observe(_subject, topic, data) {
        if (topic !== "nsPref:changed" || data !== "zen.library.last-tab" || isTornDown()) {
          return;
        }
        const nextTab = Services.prefs.getStringPref("zen.library.last-tab", "");
        if (nextTab === SECTION_ID) {
          Services.prefs.setBoolPref(PREF + "library-active", true);
        } else if (library.activeTab !== SECTION_ID) {
          // Only clear when this window's own Library switched away; ignore
          // constructor fallback writes from newly opened normal/private windows.
          Services.prefs.clearUserPref(PREF + "library-active");
        }
      },
    };
    Services.prefs.addObserver("zen.library.last-tab", lastTabObserver);
    onCleanup(
      () => {
        if (!lastTabObserver) {
          return;
        }
        try {
          Services.prefs.removeObserver("zen.library.last-tab", lastTabObserver);
        } catch {}
        lastTabObserver = null;
      },
      { onWindowClose: true }
    );
  }

  async function registerZenLibrarySection(library) {
    if (isTornDown() || !library?.zenLibrarySections) {
      return false;
    }
    if (library.zenLibrarySections[SECTION_ID]) {
      return true;
    }
    if (!librarySectionClassPromise) {
      librarySectionClassPromise = loadZenLibrarySectionClass();
    }
    const SectionClass = await librarySectionClassPromise;
    if (!SectionClass || isTornDown() || !library.isConnected || !library.zenLibrarySections) {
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

    removePreInitCommandListener();
    const lastTab = Services.prefs.getStringPref("zen.library.last-tab", "");
    const hidden = Services.prefs
      .getStringPref("zen.library.hidden-tabs", "")
      .split(",")
      .map(id => id.trim())
      .filter(Boolean);
    const wasLibraryActive = Services.prefs.getBoolPref(PREF + "library-active", false);
    if (
      !explicitHistoryCommand &&
      !hidden.includes(SECTION_ID) &&
      (lastTab === SECTION_ID || (wasLibraryActive && lastTab === "history"))
    ) {
      library.activeTab = SECTION_ID;
    } else if (wasLibraryActive && lastTab && lastTab !== SECTION_ID) {
      Services.prefs.clearUserPref(PREF + "library-active");
    }
    ensureLastTabPrefObserver(library);
    library.requestUpdate();
    return true;
  }

  async function ensureZenLibraryReady() {
    let Library = window.customElements.get("zen-library");
    if (!Library) {
      Library = await loadZenLibrary();
    }
    if (!Library?.toggle || Library.isAvailable === false) {
      return null;
    }
    await window.customElements.whenDefined("zen-library");
    if (isTornDown()) {
      return null;
    }
    const library = Library.getInstance?.() || document.querySelector("zen-library");
    if (!library || isTornDown()) {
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
    engine.setPendingSpaceFilter(workspaceId || null);
    if (!Library.isLibraryOpen || library.activeTab !== SECTION_ID) {
      Library.toggle(SECTION_ID);
    }
    await library.updateComplete;
    const section = document.querySelector("zen-tab-archive-library-section");
    section?.applyPendingSpaceFilter?.();
  }

  async function showArchivedTabs() {
    engine.setPendingSpaceFilter(null);
    const ready = await ensureZenLibraryReady();
    if (ready) {
      ready.Library.toggle(SECTION_ID);
      return;
    }
    const menu = document.getElementById("zen-tab-archive-history-menu");
    menu?.closest("menu#history-menu")?.openMenu?.(true);
  }

  async function setup() {
    onCleanup(() => {
      librarySectionClassPromise = null;
      removeZenLibrarySection();
    });

    if (!window.customElements.get("zen-library")) {
      preInitCommandListener = event => {
        const id = event?.target?.id;
        if (id === "Browser:ShowAllHistory" || id === "key_gotoHistory") {
          explicitHistoryCommand = true;
          try {
            Services.prefs.clearUserPref(PREF + "library-active");
          } catch {}
          removePreInitCommandListener();
        }
      };
      window.addEventListener?.("command", preInitCommandListener, { capture: true });
      onCleanup(removePreInitCommandListener);
    }

    await window.customElements.whenDefined("zen-library");
    if (isTornDown()) {
      return;
    }
    const library = document.querySelector("zen-library");
    if (library) {
      await registerZenLibrarySection(library);
      return;
    }
    const observer = new window.MutationObserver(() => {
      const found = document.querySelector("zen-library");
      if (found) {
        observer.disconnect();
        registerZenLibrarySection(found).catch(console.error);
      }
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
    onCleanup(() => observer.disconnect());
  }

  return {
    setup,
    showArchivedTabs,
    openArchivedForSpace,
  };
}
