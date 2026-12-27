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
 *   loadLibraryModules: () => Promise<{ html: Function, repeat: Function, ZenLibrarySearchSection: Function }|null>,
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
    const { html, repeat, ZenLibrarySearchSection } = mods;

    const live = () => window.__zenTabArchiveLibraryBridge || bridgeInstance;
    const groupKeyOf = ts => {
      const d = live().engine.startOfDay(ts);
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
            command: async () => {
              const ids = targetEntries.map(entry => entry.id);
              await activeStore
                .restore(ids, {
                  window,
                  select: false,
                  keepLibraryOpen: true,
                })
                .catch(e => {
                  console.error("Zen Tab Archive: bulk restore failed", e);
                  activeEngine.toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 });
                });
            },
          });
          items.push({
            l10nId: filtered
              ? "zen-tab-archive-library-clear-matching"
              : "zen-tab-archive-library-clear-all",
            command: async () => {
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
          if (
            this.library?.activeTab === SECTION_ID &&
            window.customElements.get("zen-library")?.isLibraryOpen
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
        Services.obs.addObserver(this.#observer, live().store.changedTopic);
      }

      disconnectedCallback() {
        super.disconnectedCallback();
        Services.obs.removeObserver(this.#observer, live().store.changedTopic);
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
        this.requestUpdate();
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
        const query = (this.searchQuery ?? "").trim().toLowerCase();
        const spaceFilter = list
          .filter(space => this.isFilterActive("space", space.uuid))
          .map(space => space.uuid);
        const reasonFilter = ["auto", "manual"].filter(r => this.isFilterActive("reason", r));

        return live().store.entries.filter(entry => {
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
            case "exclude-url": {
              const res = activeStore.toggleExcludedUrl(entry.url);
              if (res.changed) {
                activeEngine.toast(
                  res.excluded
                    ? "zen-tab-archive-toast-url-excluded"
                    : "zen-tab-archive-toast-url-unexcluded",
                  { timeout: 3000 }
                );
              }
              break;
            }
            case "exclude-domain": {
              const res = activeStore.toggleExcludedDomain(entry.url);
              if (res.changed && res.domain) {
                activeEngine.toast(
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
        if (!allEntries.length) {
          return this.#renderEmpty();
        }
        const entries = allEntries.slice(0, this.#visibleLimit);
        const splitCounts = new Map();
        for (const entry of activeStore.entries) {
          if (entry.splitGroupId) {
            splitCounts.set(entry.splitGroupId, (splitCounts.get(entry.splitGroupId) || 0) + 1);
          }
        }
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
