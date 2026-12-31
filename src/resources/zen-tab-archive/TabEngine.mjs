/* Zen Tab Archive: per-window browser/tab engine (Layer 3 adapter).
 *
 * Encapsulates all Firefox/Zen browser mechanics for a single window:
 * tab eligibility & SessionStore serialization, Space Lock & WebRTC guards,
 * cross-window sync IDs, archive/restore pipelines, split-view reconstruction,
 * pending-bucket tracking & separator buttons, and multi-action toasts.
 *
 * Every UI surface (menus, Zen Library, Pending Review panel) talks to this
 * single deep module so split-view and exclusion invariants live in one place.
 */

import {
  MIN_ARCHIVE_AFTER_MS,
  MS,
  compactEntryIcons,
  computeAutoArchiveRemainingMs,
  countPendingByWorkspace,
  formatDurationShort,
  getLastArchivedBatch,
  getSplitGroupPeers,
  groupRestoredSplitTabs,
  isBlankOrInternalUrl,
  isHttpUrl,
  isSafeIcon,
  isTabAutoArchiveStateEligible,
  isUrlExcludedByDomain,
  isUrlExcludedByUrlList,
  parseDuration,
  selectAutoArchiveCandidates,
} from "./ArchiveLogic.mjs";

const TAB_EXCLUDED_KEY = "zen-tab-archive-excluded";
const TAB_SNOOZE_KEY = "zen-tab-archive-snooze-until";
const TAB_KEPT_AT_KEY = "zen-tab-archive-kept-at";
const TAB_PENDING_SEEN_KEY = "zen-tab-archive-pending-seen";
const ZEN_ICONS = "chrome://browser/skin/zen-icons/";
const XUL_NS = "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
const HTML_NS = "http://www.w3.org/1999/xhtml";

const SAFE_ABOUT_PAGES = new Set([
  "about:addons",
  "about:config",
  "about:downloads",
  "about:home",
  "about:keyboard",
  "about:newtab",
  "about:preferences",
  "about:profiles",
  "about:protections",
  "about:settings",
  "about:support",
]);

function loadTabStateFlusher() {
  if (typeof globalThis.ChromeUtils?.importESModule !== "function") {
    return null;
  }
  for (const url of [
    "moz-src:///browser/components/sessionstore/TabStateFlusher.sys.mjs",
    "resource:///modules/sessionstore/TabStateFlusher.sys.mjs",
  ]) {
    try {
      return globalThis.ChromeUtils.importESModule(url).TabStateFlusher;
    } catch {}
  }
  return null;
}

function cssEscape(value, win = null) {
  if (typeof win?.CSS?.escape === "function") {
    return win.CSS.escape(value);
  }
  if (typeof globalThis.CSS?.escape === "function") {
    return globalThis.CSS.escape(value);
  }
  return String(value).replace(/["\\]/g, "\\$&");
}

/**
 * Creates a per-window TabEngine instance.
 *
 * @param {{
 *   window: Window,
 *   document: Document,
 *   store: object,
 *   isPrivate?: boolean,
 *   onCleanup: (fn: () => void) => void,
 *   isTornDown: () => boolean,
 *   zenIcons?: string,
 *   Services?: object,
 *   SessionStore?: object,
 *   E10SUtils?: object,
 *   gBrowser?: object,
 *   flusher?: object|null,
 * }} deps
 */
export function createTabEngine(deps) {
  const {
    window,
    document,
    store,
    isPrivate = false,
    onCleanup,
    isTornDown,
    zenIcons = ZEN_ICONS,
  } = deps;

  const Services = deps.Services ?? window.Services ?? globalThis.Services;
  const SessionStore = deps.SessionStore ?? window.SessionStore ?? globalThis.SessionStore;
  const E10SUtils = deps.E10SUtils ?? window.E10SUtils ?? globalThis.E10SUtils;
  const gBrowser = deps.gBrowser ?? window.gBrowser;
  const flusher = deps.flusher !== undefined ? deps.flusher : loadTabStateFlusher();
  const scheduleTimeout = (fn, ms) =>
    typeof window?.setTimeout === "function"
      ? window.setTimeout(fn, ms)
      : globalThis.setTimeout(fn, ms);
  const cancelTimeout = id =>
    typeof window?.clearTimeout === "function"
      ? window.clearTimeout(id)
      : globalThis.clearTimeout(id);
  const PREF = store.prefBranch;

  // Per-window state (isolated per factory call for clean multi-window & hot-reload).
  const fallbackAccessTime = new WeakMap();
  const archivingTabs = new WeakSet();
  const splitGroupKeys = new WeakMap();
  const tabItemKeys = new WeakMap();
  const notifiedPendingTabs = new WeakSet();
  const fallbackPendingSeenAt = new WeakMap();
  let nextSplitGroupKey = 0;
  let nextTabItemKey = 0;
  let pendingDescriptors = [];
  let pendingRefreshTimer = null;
  let pendingPanelController = null;
  let toastContainerObserver = null;
  let toastCleanupRegistered = false;

  // --- DOM & Formatting Helpers ----------------------------------------------

  function el(tag, attrs = {}, children = []) {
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
  }

  function setMenuChecked(item, checked) {
    if (checked) {
      item.setAttribute("checked", "true");
    } else {
      item.removeAttribute("checked");
    }
  }

  const locale = Services?.locale?.appLocaleAsBCP47 || "en-US";
  const fmt = {
    time: new Intl.DateTimeFormat(locale, { hour: "numeric", minute: "2-digit" }),
    date: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short" }),
    dateYear: new Intl.DateTimeFormat(locale, { day: "numeric", month: "short", year: "numeric" }),
    weekday: new Intl.DateTimeFormat(locale, { weekday: "long" }),
    relDay: new Intl.RelativeTimeFormat(locale, { numeric: "auto" }),
    relShort: new Intl.RelativeTimeFormat(locale, { numeric: "always", style: "short" }),
  };

  const capitalize = text => (text ? text[0].toLocaleUpperCase(locale) + text.slice(1) : "");

  function startOfDay(date) {
    const d = new Date(date);
    d.setHours(0, 0, 0, 0);
    return d;
  }

  function daysFromToday(ts) {
    return Math.round((startOfDay(ts) - startOfDay(Date.now())) / 86400e3);
  }

  function archivedDayTitle(ts) {
    const delta = daysFromToday(ts);
    if (delta >= -1 && delta <= 0) {
      return capitalize(fmt.relDay.format(delta, "day"));
    }
    if (delta >= -6 && delta < -1) {
      return capitalize(fmt.weekday.format(ts));
    }
    const sameYear = new Date(ts).getFullYear() === new Date().getFullYear();
    return sameYear ? fmt.date.format(ts) : fmt.dateYear.format(ts);
  }

  function relativeAgeText(ts) {
    const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diffSec < 60) {
      return fmt.relShort.format(0, "minute");
    }
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) {
      return fmt.relShort.format(-diffMin, "minute");
    }
    const diffHr = Math.floor(diffMin / 60);
    if (diffHr < 24) {
      return fmt.relShort.format(-diffHr, "hour");
    }
    const diffDay = Math.floor(diffHr / 24);
    if (diffDay < 30) {
      return fmt.relShort.format(-diffDay, "day");
    }
    return fmt.relShort.format(-Math.floor(diffDay / 30), "month");
  }

  function formatDuration(ms, opts = {}) {
    const locale = Services?.locale?.appLocaleAsBCP47 || undefined;
    return formatDurationShort(ms, { locale, ...opts });
  }

  function hostOf(url) {
    try {
      if (Services?.io?.newURI) {
        return Services.io.newURI(url).displayHost.replace(/^www\./, "") || url;
      }
      return new URL(url).hostname.replace(/^www\./, "") || url;
    } catch {
      return url;
    }
  }

  // --- Spaces, Tabs & Toast --------------------------------------------------

  function spaces() {
    try {
      return window.gZenWorkspaces?.getWorkspaces() ?? [];
    } catch {
      return [];
    }
  }

  function spaceById(id) {
    return spaces().find(space => space.uuid === id) ?? null;
  }

  function getActiveWorkspaceId() {
    return window.gZenWorkspaces?.activeWorkspace || "";
  }

  function allWindowTabs() {
    const source = window.gZenWorkspaces?.allStoredTabs ?? gBrowser?.tabs ?? [];
    return [...new Set(source)];
  }

  function getPendingSpaceFilter() {
    return window.__zenTabArchivePendingSpaceFilter ?? null;
  }

  function setPendingSpaceFilter(workspaceId) {
    window.__zenTabArchivePendingSpaceFilter = workspaceId || null;
  }

  async function toast(messageId, { button, extraButtons, ...options } = {}) {
    try {
      const manager = window.gZenUIManager;
      const wrapCommand = spec => async event => {
        const action = event.currentTarget;
        if (action.disabled) {
          return;
        }
        action.disabled = true;
        try {
          await spec.command(event);
          if (action.isConnected && !spec.keepToastOpen) {
            manager.hideToast?.(messageId);
          }
        } catch {
          action.disabled = false;
          if (spec.errorToastId) {
            toast(spec.errorToastId, { timeout: 4000 });
          } else {
            saveFailed();
          }
        }
      };

      if (button) {
        options.button = {
          id: button.id,
          command: wrapCommand(button),
        };
      }
      const shown = manager?.showToast(messageId, options);
      const toastContainer = document.getElementById("zen-toast-container");
      const toastEl = toastContainer
        ? [...toastContainer.children].find(
            child =>
              child._messageId === messageId ||
              child.querySelector(`label[data-l10n-id="${cssEscape(messageId, window)}"]`)
          )
        : null;
      if (toastEl) {
        toastEl.setAttribute("data-zen-tab-archive-toast", "true");
        toastContainer?.setAttribute("data-zen-tab-archive-toast", "true");
        if (toastContainer && !toastContainerObserver && typeof window.MutationObserver === "function") {
          const syncToastContainer = () => {
            if (!toastContainer.querySelector('.zen-toast[data-zen-tab-archive-toast="true"]')) {
              toastContainer.removeAttribute("data-zen-tab-archive-toast");
              toastContainerObserver?.disconnect();
              toastContainerObserver = null;
            }
          };
          toastContainerObserver = new window.MutationObserver(syncToastContainer);
          toastContainerObserver.observe(toastContainer, { childList: true });
          if (!toastCleanupRegistered) {
            toastCleanupRegistered = true;
            onCleanup(() => {
              toastContainerObserver?.disconnect();
              toastContainerObserver = null;
              document
                .getElementById("zen-toast-container")
                ?.removeAttribute("data-zen-tab-archive-toast");
            });
          }
        }
        for (const stale of toastEl.querySelectorAll(
          ':scope > :is(button, toolbarbutton)[data-zen-tab-archive-extra="true"]'
        )) {
          stale.remove();
        }
      }
      const action = toastEl?.querySelector(
        ':scope > :is(button, toolbarbutton):not([data-zen-tab-archive-extra="true"])'
      );
      if (action && button) {
        action.disabled = false;
        const label = button.labelId ?? "zen-tab-archive-toast-undo";
        document.l10n?.setAttributes(action, label, button.l10nArgs);
      } else {
        action?.remove();
      }
      if (toastEl && Array.isArray(extraButtons) && extraButtons.length) {
        for (const extra of extraButtons) {
          const extraBtn = el("toolbarbutton", {
            id: extra.id,
            class: "zen-raised-button zen-squircle-before",
            "data-zen-tab-archive-extra": "true",
          });
          document.l10n?.setAttributes(extraBtn, extra.labelId, extra.l10nArgs);
          extraBtn.addEventListener("command", wrapCommand(extra));
          toastEl.appendChild(extraBtn);
        }
        toastEl.setAttribute("button", "true");
      }
      await shown;
    } catch (e) {
      console.error("Zen Tab Archive: toast failed", e);
    }
  }

  function saveFailed() {
    toast("zen-tab-archive-toast-save-failed", { timeout: 4000 });
  }

  function hidePendingToast() {
    window.gZenUIManager?.hideToast?.("zen-tab-archive-toast-pending");
  }

  // --- Tab Inspection & Session State ----------------------------------------

  function fallbackHistoryEntry(url, title, userContextId = 0) {
    if (typeof url !== "string") {
      return null;
    }
    let uri;
    try {
      uri = Services.io.newURI(url);
    } catch {
      return null;
    }
    const baseAbout = uri.spec.split(/[?#]/, 1)[0].toLowerCase();
    if (uri.scheme !== "http" && uri.scheme !== "https" && !SAFE_ABOUT_PAGES.has(baseAbout)) {
      return null;
    }
    let triggeringPrincipal_base64;
    try {
      const principal =
        uri.scheme === "about"
          ? Services.scriptSecurityManager.getSystemPrincipal()
          : Services.scriptSecurityManager.createNullPrincipal({ userContextId });
      triggeringPrincipal_base64 = E10SUtils.serializePrincipal(principal);
    } catch {
      return null;
    }
    return {
      url,
      title: title || url,
      triggeringPrincipal_base64,
    };
  }

  function canManualArchive(tab) {
    return (
      !isPrivate &&
      tab?.isConnected &&
      tab.ownerDocument === document &&
      !tab.closing &&
      tab.linkedBrowser &&
      !tab.hasAttribute("zen-empty-tab") &&
      !tab.hasAttribute("zen-glance-tab") &&
      !tab.hasAttribute("glance-id")
    );
  }

  function isGlanceParentTab(tab) {
    return (
      !isPrivate &&
      tab?.isConnected &&
      tab.ownerDocument === document &&
      !tab.closing &&
      !!tab.linkedBrowser &&
      !tab.hasAttribute("zen-empty-tab") &&
      !tab.hasAttribute("zen-glance-tab") &&
      tab.hasAttribute("glance-id")
    );
  }

  function tabUrl(tab, state) {
    const entries = state?.entries ?? [];
    const entry = entries[(state?.index || entries.length) - 1];
    const current = tab.linkedBrowser?.currentURI?.spec;
    return current && current !== "about:blank" ? current : entry?.url || current || "";
  }

  function ensureHistory(state, url, title) {
    if (state.entries?.length) {
      return;
    }
    const fallback = fallbackHistoryEntry(url, title, state.userContextId || 0);
    if (!fallback) {
      throw new Error("No restorable tab history");
    }
    state.entries = [fallback];
    state.index = 1;
  }

  function uniqueObjectKey(obj, prefix) {
    if (!splitGroupKeys.has(obj)) {
      splitGroupKeys.set(obj, `${prefix}-${++nextSplitGroupKey}`);
    }
    return splitGroupKeys.get(obj);
  }

  function stableTabKey(tab) {
    if (!tab) {
      return "";
    }
    if (!tabItemKeys.has(tab)) {
      tabItemKeys.set(tab, String(++nextTabItemKey));
    }
    return tabItemKeys.get(tab);
  }

  function getSplitGroupId(tab) {
    if (Array.isArray(window.gZenViewSplitter?._data)) {
      const group = window.gZenViewSplitter._data.find(g => g?.tabs?.includes(tab));
      if (group) {
        return group.groupId !== undefined && group.groupId !== null
          ? `split-data-${group.groupId}`
          : uniqueObjectKey(group, "split-data");
      }
    }
    if (tab.group?.hasAttribute("split-view-group")) {
      return tab.group.id ? `split-dom-${tab.group.id}` : uniqueObjectKey(tab.group, "split-dom");
    }
    return null;
  }

  function getEffectiveLastAccessed(tab, now) {
    const raw = tab.lastAccessed;
    const recorded = Math.max(fallbackAccessTime.get(tab) ?? 0, getTabKeptAt(tab));
    if (Number.isFinite(raw) && raw > 0) {
      return Math.max(raw, recorded);
    }
    if (!recorded) {
      fallbackAccessTime.set(tab, now);
      return now;
    }
    return recorded;
  }

  function isTabManuallyExcluded(tab) {
    if (!tab) {
      return false;
    }
    try {
      return SessionStore.getCustomTabValue(tab, TAB_EXCLUDED_KEY) === "1";
    } catch {
      return false;
    }
  }

  function setTabManuallyExcluded(tab, excluded) {
    if (!tab) {
      return;
    }
    try {
      if (excluded) {
        SessionStore.setCustomTabValue(tab, TAB_EXCLUDED_KEY, "1");
        tab.setAttribute(TAB_EXCLUDED_KEY, "true");
      } else {
        SessionStore.deleteCustomTabValue(tab, TAB_EXCLUDED_KEY);
        tab.removeAttribute(TAB_EXCLUDED_KEY);
      }
    } catch (e) {
      console.error("Zen Tab Archive: could not update tab exclusion", e);
    }
  }

  function getTabSnoozedUntil(tab) {
    if (!tab) {
      return 0;
    }
    try {
      const raw = SessionStore.getCustomTabValue(tab, TAB_SNOOZE_KEY);
      if (!raw) {
        return 0;
      }
      const ts = Number(raw);
      return Number.isFinite(ts) && ts > 0 ? ts : 0;
    } catch {
      return 0;
    }
  }

  function setTabSnoozedUntil(tab, ts) {
    if (!tab) {
      return;
    }
    try {
      if (Number.isFinite(ts) && ts > 0) {
        SessionStore.setCustomTabValue(tab, TAB_SNOOZE_KEY, String(Math.round(ts)));
      } else {
        SessionStore.deleteCustomTabValue(tab, TAB_SNOOZE_KEY);
      }
    } catch (e) {
      console.error("Zen Tab Archive: could not update tab snooze", e);
    }
  }

  function getTabKeptAt(tab) {
    if (!tab) {
      return 0;
    }
    try {
      const raw = SessionStore.getCustomTabValue(tab, TAB_KEPT_AT_KEY);
      if (!raw) {
        return 0;
      }
      const ts = Number(raw);
      return Number.isFinite(ts) && ts > 0 ? ts : 0;
    } catch {
      return 0;
    }
  }

  function setTabKeptAt(tab, ts) {
    if (!tab) {
      return;
    }
    try {
      if (Number.isFinite(ts) && ts > 0) {
        SessionStore.setCustomTabValue(tab, TAB_KEPT_AT_KEY, String(Math.round(ts)));
      } else {
        SessionStore.deleteCustomTabValue(tab, TAB_KEPT_AT_KEY);
      }
    } catch (e) {
      console.error("Zen Tab Archive: could not update tab kept-at timestamp", e);
    }
  }

  function stripTransientExtData(state) {
    if (!state?.extData || typeof state.extData !== "object") {
      return;
    }
    delete state.extData[TAB_PENDING_SEEN_KEY];
    delete state.extData[TAB_KEPT_AT_KEY];
    if (!Object.keys(state.extData).length) {
      delete state.extData;
    }
  }

  function getTabPendingSeenAt(tab) {
    if (!tab) {
      return 0;
    }
    try {
      const raw = SessionStore.getCustomTabValue(tab, TAB_PENDING_SEEN_KEY);
      if (raw) {
        const ts = Number(raw);
        return Number.isFinite(ts) && ts > 0 ? ts : 0;
      }
      return 0;
    } catch {
      return fallbackPendingSeenAt.get(tab) || 0;
    }
  }

  function isTabPendingSeen(tab, lastAccessed = null) {
    if (!tab) {
      return false;
    }
    const seenAt = getTabPendingSeenAt(tab);
    if (!seenAt) {
      return false;
    }
    const current =
      Number.isFinite(lastAccessed) && lastAccessed > 0
        ? Math.round(lastAccessed)
        : Math.round(getEffectiveLastAccessed(tab, Date.now()));
    return current > 0 && seenAt >= current;
  }

  function setTabPendingSeen(tab, seen, lastAccessed = null) {
    if (!tab) {
      return false;
    }
    if (seen) {
      const target =
        Number.isFinite(lastAccessed) && lastAccessed > 0
          ? Math.round(lastAccessed)
          : Math.round(getEffectiveLastAccessed(tab, Date.now()));
      if (!(target > 0)) {
        return false;
      }
      if (getTabPendingSeenAt(tab) >= target) {
        return false;
      }
      try {
        SessionStore.setCustomTabValue(tab, TAB_PENDING_SEEN_KEY, String(target));
        fallbackPendingSeenAt.delete(tab);
      } catch (e) {
        fallbackPendingSeenAt.set(tab, target);
        console.error("Zen Tab Archive: could not update tab pending-seen state", e);
      }
      return true;
    }
    const hadFallback = fallbackPendingSeenAt.delete(tab);
    let hadStored = false;
    try {
      hadStored = !!SessionStore.getCustomTabValue(tab, TAB_PENDING_SEEN_KEY);
      if (hadStored) {
        SessionStore.deleteCustomTabValue(tab, TAB_PENDING_SEEN_KEY);
      }
    } catch (e) {
      console.error("Zen Tab Archive: could not clear tab pending-seen state", e);
    }
    return hadFallback || hadStored;
  }

  function markPendingTabsSeen(tabs, { syncUI = true } = {}) {
    let changed = false;
    const syncUpdates = [];
    const now = Date.now();
    const pendingByTab = new Map(pendingDescriptors.map(desc => [desc.tab, desc]));
    for (const tab of tabs ?? []) {
      if (!tab) {
        continue;
      }
      const desc = pendingByTab.get(tab);
      const seenAt =
        Number.isFinite(desc?.lastAccessed) && desc.lastAccessed > 0
          ? Math.round(desc.lastAccessed)
          : Math.round(getEffectiveLastAccessed(tab, now));
      if (setTabPendingSeen(tab, true, seenAt)) {
        changed = true;
        if (tab.id && !tab.pinned) {
          syncUpdates.push({ syncId: tab.id, pendingSeenAt: seenAt });
        }
      }
    }
    if (syncUpdates.length) {
      store.propagateSyncedTabState?.(window, syncUpdates);
    }
    if (changed && syncUI) {
      syncPendingSeparatorButtons();
    }
    return changed;
  }

  function getLiveSplitGroupTabs(tab) {
    if (!tab) {
      return [];
    }
    const groups = window.gZenViewSplitter?._data;
    if (Array.isArray(groups)) {
      const group = groups.find(g => Array.isArray(g?.tabs) && g.tabs.includes(tab));
      if (group?.tabs?.length) {
        return group.tabs.filter(canManualArchive);
      }
    }
    if (tab.group?.hasAttribute("split-view-group") && Array.isArray(tab.group.tabs)) {
      return [...tab.group.tabs].filter(canManualArchive);
    }
    const groupId = getSplitGroupId(tab);
    if (groupId) {
      return allWindowTabs().filter(
        other => getSplitGroupId(other) === groupId && canManualArchive(other)
      );
    }
    return [];
  }

  function expandTabsWithSplitPeers(tabs) {
    const expanded = new Set();
    for (const tab of tabs) {
      if (!tab) {
        continue;
      }
      const splitPeers = getLiveSplitGroupTabs(tab);
      if (splitPeers.length >= 2) {
        for (const peer of splitPeers) {
          expanded.add(peer);
        }
      } else {
        expanded.add(tab);
      }
    }
    return [...expanded];
  }

  function canExcludeTabFromAutoArchive(tab) {
    return (
      !isPrivate &&
      canManualArchive(tab) &&
      !tab.pinned &&
      !tab.hasAttribute("zen-essential") &&
      !tab.group?.isZenFolder &&
      !tab.closest?.("zen-folder") &&
      !tab.hasAttribute("zen-live-folder-item-id")
    );
  }

  function setTabsExcluded(tabs, excluded, { showFeedback = true } = {}) {
    const targets = expandTabsWithSplitPeers(tabs).filter(canExcludeTabFromAutoArchive);
    if (!targets.length) {
      return 0;
    }
    const nextExcluded =
      typeof excluded === "boolean" ? excluded : !targets.every(isTabManuallyExcluded);
    const syncUpdates = [];
    for (const tab of targets) {
      setTabManuallyExcluded(tab, nextExcluded);
      notifiedPendingTabs.delete(tab);
      setTabPendingSeen(tab, false);
      if (tab.id) {
        syncUpdates.push({ syncId: tab.id, excluded: nextExcluded, clearPending: true });
      }
    }
    if (syncUpdates.length) {
      store.propagateSyncedTabState?.(window, syncUpdates);
    }
    refreshPendingBucket({ notifyNew: false });
    if (showFeedback) {
      toast(
        nextExcluded
          ? "zen-tab-archive-toast-tab-excluded"
          : "zen-tab-archive-toast-tab-unexcluded",
        { l10nArgs: { tabCount: targets.length }, timeout: 3000 }
      );
    }
    return targets.length;
  }

  function snoozeTabs(tabs, durationMs, { showFeedback = false } = {}) {
    const targets = expandTabsWithSplitPeers(tabs).filter(canManualArchive);
    if (!targets.length || !Number.isFinite(durationMs) || durationMs <= 0) {
      return 0;
    }
    const until = Date.now() + durationMs;
    const syncUpdates = [];
    for (const tab of targets) {
      setTabSnoozedUntil(tab, until);
      notifiedPendingTabs.delete(tab);
      setTabPendingSeen(tab, false);
      if (tab.id) {
        syncUpdates.push({ syncId: tab.id, snoozedUntil: until, clearPending: true });
      }
    }
    if (syncUpdates.length) {
      store.propagateSyncedTabState?.(window, syncUpdates);
    }
    refreshPendingBucket({ notifyNew: false });
    if (showFeedback) {
      toast("zen-tab-archive-toast-delayed", {
        l10nArgs: { tabCount: targets.length, duration: formatDuration(durationMs) || "1h" },
        timeout: 3000,
      });
    }
    return targets.length;
  }

  function keepTabsOpen(tabs, { showFeedback = false } = {}) {
    const targets = expandTabsWithSplitPeers(tabs).filter(canManualArchive);
    if (!targets.length) {
      return 0;
    }
    const now = Date.now();
    const syncUpdates = [];
    for (const tab of targets) {
      const wsId = tab.getAttribute("zen-workspace-id") || getActiveWorkspaceId();
      const threshold = store.getEffectiveThresholdMs(wsId);
      fallbackAccessTime.set(tab, now);
      setTabKeptAt(tab, now);
      let clearedSnooze = false;
      const snoozed = getTabSnoozedUntil(tab);
      if (snoozed > 0 && (threshold === null || snoozed <= now + threshold)) {
        setTabSnoozedUntil(tab, 0);
        clearedSnooze = true;
      }
      notifiedPendingTabs.delete(tab);
      setTabPendingSeen(tab, false);
      if (tab.id) {
        syncUpdates.push({
          syncId: tab.id,
          lastAccessed: now,
          keptAt: now,
          ...(clearedSnooze ? { snoozedUntil: 0 } : {}),
          clearPending: true,
        });
      }
    }
    if (syncUpdates.length) {
      store.propagateSyncedTabState?.(window, syncUpdates);
    }
    refreshPendingBucket({ notifyNew: false });
    if (showFeedback) {
      toast("zen-tab-archive-toast-kept", {
        l10nArgs: { tabCount: targets.length },
        timeout: 3000,
      });
    }
    return targets.length;
  }

  async function promptCustomDelay(tabs) {
    const [title, text] = await document.l10n.formatValues([
      "zen-tab-archive-delay-custom-title",
      "zen-tab-archive-delay-custom-prompt",
    ]);
    const input = { value: "2h" };
    const ok = Services.prompt.prompt(
      window,
      title || "Delay Auto-Archive",
      text || "Delay auto-archiving these tabs by (e.g. 30m, 2h, 1d):",
      input,
      null,
      {}
    );
    if (!ok) {
      return 0;
    }
    const parsed = parseDuration(input.value);
    if (typeof parsed !== "number" || parsed < MIN_ARCHIVE_AFTER_MS) {
      toast("zen-tab-archive-toast-invalid-duration", { timeout: 3500 });
      return 0;
    }
    return snoozeTabs(tabs, parsed, { showFeedback: true });
  }

  function pinPendingTab(tab) {
    if (!tab?.isConnected || tab.pinned) {
      return;
    }
    const workspaces = window.gZenWorkspaces;
    const activeWs = getActiveWorkspaceId();
    const origWs = tab.getAttribute("zen-workspace-id") || "";
    gBrowser.pinTab(tab);
    if (origWs && activeWs && origWs !== activeWs && workspaces?.moveTabToWorkspace) {
      const prevLastSelected = workspaces.lastSelectedWorkspaceTabs?.[origWs];
      workspaces.moveTabToWorkspace(tab, origWs);
      if (prevLastSelected === tab && workspaces.lastSelectedWorkspaceTabs) {
        workspaces.lastSelectedWorkspaceTabs[origWs] = tab;
      }
      workspaces.workspaceElement?.(activeWs)?.checkPinsExistence?.();
      workspaces.workspaceElement?.(origWs)?.checkPinsExistence?.();
    }
    schedulePendingBucketRefresh(50);
  }

  function getLocalTabUrl(tab) {
    const spec = tab?.linkedBrowser?.currentURI?.spec || "";
    if (spec && spec !== "about:blank") {
      return spec;
    }
    try {
      const lazyUrl = SessionStore.getLazyTabValue?.(tab, "url");
      if (lazyUrl && lazyUrl !== "about:blank") {
        return lazyUrl;
      }
      const state = JSON.parse(SessionStore.getTabState(tab));
      return tabUrl(tab, state);
    } catch {
      return spec;
    }
  }

  function findSyncedOwnerForLocalTab(tab) {
    if (!tab?.id || tab._zenContentsVisible) {
      return null;
    }
    return store.findSyncedOwner?.(window, tab.id, { pinned: !!tab.pinned }) ?? null;
  }

  function isSyncedLocalWindow() {
    return (
      !isPrivate &&
      !window.closed &&
      !window._zenClosingWindow &&
      !window.gZenWorkspaces?.privateWindowOrDisabled &&
      !document.documentElement?.hasAttribute?.("zen-unsynced-window")
    );
  }

  function findSyncedOwner(syncId) {
    if (!syncId || !isSyncedLocalWindow()) {
      return null;
    }
    const ownerTab = allWindowTabs().find(
      tab => tab?.id === syncId && tab._zenContentsVisible === true && canManualArchive(tab)
    );
    if (!ownerTab) {
      return null;
    }
    return {
      tab: ownerTab,
      gBrowser,
      getUrl: () => getLocalTabUrl(ownerTab),
      flush: () =>
        flusher && ownerTab.linkedBrowser
          ? flusher.flush(ownerTab.linkedBrowser).catch(() => {})
          : Promise.resolve(),
      buildEntry: opts => entryFromTab(ownerTab, opts),
    };
  }

  function getTabUrlForExclusion(tab) {
    const ownerUrl = findSyncedOwnerForLocalTab(tab)?.getUrl?.();
    if (ownerUrl && ownerUrl !== "about:blank") {
      return ownerUrl;
    }
    return getLocalTabUrl(tab);
  }

  function syncUrlDomainExclusionItems(url, urlItem, domainItem) {
    const urlState = store.getUrlExclusionState(url);
    if (urlItem) {
      urlItem.hidden = !urlState.url;
      if (!urlItem.hidden) {
        setMenuChecked(urlItem, urlState.matched);
        urlItem.disabled = urlState.matched && !urlState.exact;
      }
    }

    const domainState = store.getDomainExclusionState(url);
    if (domainItem) {
      domainItem.hidden = !domainState.domain;
      if (!domainItem.hidden) {
        document.l10n?.setAttributes(domainItem, "zen-tab-archive-exclude-domain", {
          domain: domainState.domain,
        });
        setMenuChecked(domainItem, domainState.matched);
        domainItem.disabled = domainState.matched && !domainState.exact;
      }
    }
    return { urlState, domainState };
  }

  function toggleUrlExclusion(url, mode = "toggle") {
    const res = store.toggleExcludedUrl(url, mode);
    if (res?.changed) {
      toast(
        res.excluded
          ? "zen-tab-archive-toast-url-excluded"
          : "zen-tab-archive-toast-url-unexcluded",
        { timeout: 3000 }
      );
    }
    return res;
  }

  function toggleDomainExclusion(url, mode = "toggle") {
    const res = store.toggleExcludedDomain(url, mode);
    if (res?.changed && res.domain) {
      toast(
        res.excluded
          ? "zen-tab-archive-toast-domain-excluded"
          : "zen-tab-archive-toast-domain-unexcluded",
        { l10nArgs: { domain: res.domain }, timeout: 3000 }
      );
    }
    return res;
  }

  function isSpaceLocked(workspaceId) {
    if (!workspaceId) {
      return false;
    }
    try {
      return !!window.gZenWorkspaces?.isSpaceLocked?.(workspaceId);
    } catch {
      return false;
    }
  }

  function hasActiveWebRTC(tab) {
    const browser = tab?.linkedBrowser;
    if (!browser) {
      return false;
    }
    try {
      if (window.webrtcUI?.browserHasStreams?.(browser)) {
        return true;
      }
    } catch {}
    try {
      if (browser.browsingContext?.currentWindowGlobal?.hasActivePeerConnections?.()) {
        return true;
      }
    } catch {}
    return false;
  }

  function isUnpinnedSyncedWindow() {
    if (!isSyncedLocalWindow()) {
      return false;
    }
    if (typeof store.isUnpinnedWindowSyncEnabled === "function") {
      return store.isUnpinnedWindowSyncEnabled();
    }
    try {
      return (
        (Services?.prefs?.getBoolPref?.("zen.window-sync.enabled", true) ?? true) &&
        !(Services?.prefs?.getBoolPref?.("zen.window-sync.sync-only-pinned-tabs", false) ?? false)
      );
    } catch {
      return false;
    }
  }

  function getSyncedTabStates({ skipAudible = true } = {}) {
    if (!isUnpinnedSyncedWindow()) {
      return null;
    }
    const now = Date.now();
    const protectedIds = new Set();
    const lastAccessedBySyncId = [];
    const snoozedUntilBySyncId = [];
    const keptAtBySyncId = [];
    const seenPendingBySyncId = [];
    const ownedSyncIds = [];
    const ownerUrlBySyncId = [];
    const pendingByTab = new Map(pendingDescriptors.map(desc => [desc.tab, desc]));
    const markProtected = tab => {
      if (tab?.id) {
        protectedIds.add(tab.id);
      }
    };
    markProtected(gBrowser?.selectedTab);
    for (const tab of gBrowser?.selectedTabs ?? []) {
      markProtected(tab);
    }
    for (const browser of gBrowser?.selectedBrowsers ?? []) {
      markProtected(gBrowser.getTabForBrowser?.(browser));
    }
    for (const tab of allWindowTabs()) {
      if (!tab?.id) {
        continue;
      }
      if (
        tab.undiscardable ||
        tab.linkedBrowser?.zenModeActive ||
        hasActiveWebRTC(tab) ||
        isTabManuallyExcluded(tab)
      ) {
        protectedIds.add(tab.id);
      } else if (
        skipAudible &&
        (tab.soundPlaying ||
          tab.hasAttribute("soundplaying") ||
          tab.pictureinpicture ||
          tab.hasAttribute("pictureinpicture"))
      ) {
        protectedIds.add(tab.id);
      }
      if (!tab.pinned) {
        const lastAccessed = getEffectiveLastAccessed(tab, now);
        if (lastAccessed > 0) {
          lastAccessedBySyncId.push([tab.id, lastAccessed]);
        }
        const snoozedUntil = getTabSnoozedUntil(tab);
        if (snoozedUntil > 0) {
          snoozedUntilBySyncId.push([tab.id, snoozedUntil]);
        }
        const keptAt = getTabKeptAt(tab);
        if (keptAt > 0) {
          keptAtBySyncId.push([tab.id, keptAt]);
        }
        const pendingDesc = pendingByTab.get(tab);
        if (pendingDesc) {
          const seenAt = getTabPendingSeenAt(tab);
          const pendingLast = Math.round(pendingDesc.lastAccessed || lastAccessed);
          if (seenAt > 0 && pendingLast > 0 && seenAt >= pendingLast) {
            seenPendingBySyncId.push([tab.id, seenAt]);
          }
        }
        if (tab._zenContentsVisible === true && canManualArchive(tab)) {
          ownedSyncIds.push(tab.id);
          const spec = tab.linkedBrowser?.currentURI?.spec || "";
          const quickUrl =
            spec && spec !== "about:blank"
              ? spec
              : SessionStore.getLazyTabValue?.(tab, "url") || "";
          if (quickUrl && quickUrl !== "about:blank") {
            ownerUrlBySyncId.push([tab.id, quickUrl]);
          }
        }
      }
    }
    return {
      protectedSyncIds: [...protectedIds],
      lastAccessedBySyncId,
      snoozedUntilBySyncId,
      keptAtBySyncId,
      seenPendingBySyncId,
      ownedSyncIds,
      ownerUrlBySyncId,
    };
  }

  function getProtectedSyncIds({ skipAudible = true } = {}) {
    return getSyncedTabStates({ skipAudible })?.protectedSyncIds ?? [];
  }

  function applySyncedTabState(updates) {
    if (!Array.isArray(updates) || !updates.length || !isUnpinnedSyncedWindow()) {
      return;
    }
    const bySyncId = new Map();
    for (const tab of allWindowTabs()) {
      if (tab?.id) {
        bySyncId.set(tab.id, tab);
      }
    }
    let changed = false;
    for (const update of updates) {
      const tab = update?.syncId ? bySyncId.get(update.syncId) : null;
      if (!tab) {
        continue;
      }
      if (typeof update.excluded === "boolean") {
        setTabManuallyExcluded(tab, update.excluded);
        changed = true;
      }
      if (typeof update.snoozedUntil === "number") {
        if (update.snoozedUntil === 0) {
          const localSnoozed = getTabSnoozedUntil(tab);
          if (localSnoozed > 0) {
            if (Number.isFinite(update.lastAccessed) && update.lastAccessed > 0) {
              const wsId = tab.getAttribute("zen-workspace-id") || getActiveWorkspaceId();
              const threshold = store.getEffectiveThresholdMs(wsId);
              if (threshold === null || localSnoozed <= update.lastAccessed + threshold) {
                setTabSnoozedUntil(tab, 0);
                changed = true;
              }
            } else {
              setTabSnoozedUntil(tab, 0);
              changed = true;
            }
          }
        } else {
          const next = Math.max(getTabSnoozedUntil(tab), update.snoozedUntil);
          setTabSnoozedUntil(tab, next);
          changed = true;
        }
      }
      if (typeof update.keptAt === "number") {
        if (update.keptAt === 0) {
          if (getTabKeptAt(tab) > 0) {
            setTabKeptAt(tab, 0);
            changed = true;
          }
        } else if (Number.isFinite(update.keptAt) && update.keptAt > getTabKeptAt(tab)) {
          setTabKeptAt(tab, update.keptAt);
          changed = true;
        }
      }
      if (Number.isFinite(update.lastAccessed) && update.lastAccessed > 0) {
        const prev = fallbackAccessTime.get(tab) || 0;
        if (update.lastAccessed > prev) {
          fallbackAccessTime.set(tab, update.lastAccessed);
          changed = true;
        }
      }
      if (update.clearPending) {
        notifiedPendingTabs.delete(tab);
        setTabPendingSeen(tab, false);
        changed = true;
      }
      if (Number.isFinite(update.pendingSeenAt) && update.pendingSeenAt > 0) {
        if (setTabPendingSeen(tab, true, update.pendingSeenAt)) {
          changed = true;
        }
      } else if (typeof update.pendingSeen === "boolean") {
        if (setTabPendingSeen(tab, update.pendingSeen)) {
          changed = true;
        }
      }
    }
    if (changed && store.shouldAskBeforeArchive()) {
      schedulePendingBucketRefresh();
    }
  }

  function readTabStateFlags(tab, { protectedSyncIds = null } = {}) {
    const workspaceId = tab?.getAttribute?.("zen-workspace-id") || getActiveWorkspaceId();
    return {
      workspaceId,
      isPrivate,
      isConnected: !!tab?.isConnected && tab.ownerDocument === document,
      closing: !!tab?.closing,
      hasBrowser: !!tab?.linkedBrowser,
      selected: !!tab?.selected || tab === gBrowser?.selectedTab,
      pinned: !!tab?.pinned,
      isEssential: !!tab?.hasAttribute("zen-essential"),
      inFolder: !!(tab?.group?.isZenFolder || tab?.closest?.("zen-folder")),
      isEmptyTab: !!tab?.hasAttribute("zen-empty-tab"),
      isGlance: !!(tab?.hasAttribute("zen-glance-tab") || tab?.hasAttribute("glance-id")),
      isLiveFolderItem: !!tab?.hasAttribute("zen-live-folder-item-id"),
      undiscardable: !!tab?.undiscardable,
      zenModeActive: !!tab?.linkedBrowser?.zenModeActive,
      isSpaceLocked: isSpaceLocked(workspaceId),
      hasActiveWebRTC: hasActiveWebRTC(tab),
      protectedSyncTab: !!(protectedSyncIds && tab?.id && protectedSyncIds.has(tab.id)),
      excluded: isTabManuallyExcluded(tab),
      soundPlaying: !!(tab?.soundPlaying || tab?.hasAttribute("soundplaying")),
      pictureInPicture: !!(tab?.pictureinpicture || tab?.hasAttribute("pictureinpicture")),
    };
  }

  function isAutoArchivableTabState(tab, skipAudible = true, protectedSyncIds = null) {
    return isTabAutoArchiveStateEligible(readTabStateFlags(tab, { protectedSyncIds }), {
      skipAudible,
    });
  }

  function describeTab(
    tab,
    now,
    {
      thresholdMs = 0,
      getThresholdMs = null,
      skipAudible = true,
      protectedSyncIds = null,
      syncedTabState = null,
    } = {}
  ) {
    const effectiveProtectedIds = protectedSyncIds || syncedTabState?.protectedSyncIds || null;
    const flags = readTabStateFlags(tab, { protectedSyncIds: effectiveProtectedIds });
    const syncedSnoozedUntil = tab?.id ? syncedTabState?.snoozedUntilBySyncId?.get(tab.id) || 0 : 0;
    const snoozedUntil = Math.max(getTabSnoozedUntil(tab), syncedSnoozedUntil);
    const syncedLastAccessed = tab?.id ? syncedTabState?.lastAccessedBySyncId?.get(tab.id) || 0 : 0;
    const lastAccessed = Math.max(getEffectiveLastAccessed(tab, now), syncedLastAccessed);
    const splitGroupId = getSplitGroupId(tab);

    const effectiveThreshold =
      typeof getThresholdMs === "function"
        ? getThresholdMs({ workspaceId: flags.workspaceId })
        : thresholdMs;
    const disabledForTab = typeof getThresholdMs === "function" && effectiveThreshold === null;
    const hasDueFilter = effectiveThreshold > 0 || typeof getThresholdMs === "function";

    const cheaplyExcluded =
      disabledForTab ||
      !isTabAutoArchiveStateEligible(flags, { skipAudible }) ||
      (hasDueFilter && snoozedUntil > 0 && now < snoozedUntil) ||
      (effectiveThreshold > 0 && now - lastAccessed < effectiveThreshold);

    let url = tab.linkedBrowser?.currentURI?.spec || "";
    if (!cheaplyExcluded) {
      if (!tab._zenContentsVisible && tab?.id) {
        const ownerUrl =
          syncedTabState?.ownerUrlBySyncId?.get(tab.id) ||
          findSyncedOwnerForLocalTab(tab)?.getUrl?.() ||
          "";
        if (ownerUrl && ownerUrl !== "about:blank") {
          url = ownerUrl;
        }
      }
      if (!url || url === "about:blank") {
        url = getLocalTabUrl(tab);
      }
    }

    return {
      id: stableTabKey(tab),
      tab,
      ...flags,
      snoozedUntil,
      title: tab?.zenStaticLabel || tab?.label || url,
      url,
      lastAccessed,
      splitGroupId,
    };
  }

  function entryFromTab(tab, { reason = "manual", now = Date.now() } = {}) {
    const state = JSON.parse(SessionStore.getTabState(tab));
    state.zenSyncId = null;
    delete state.zenPinnedId;
    delete state._zenIsActiveTab;
    delete state.zenLiveFolderItemId;
    delete state.splitViewId;
    stripTransientExtData(state);
    if (tab.group?.hasAttribute("split-view-group")) {
      delete state.groupId;
    }

    const copy = tab.hasAttribute("zen-essential");
    if (copy) {
      state.zenEssential = false;
      state.pinned = false;
      state.zenPinnedIcon = null;
      delete state.zenHasStaticIcon;
      delete state.zenStaticLabel;
      delete state._zenPinnedInitialState;
      delete state.groupId;
    }

    if (state.image && !isSafeIcon(state.image)) {
      delete state.image;
    }

    const url = tabUrl(tab, state);
    ensureHistory(state, url, tab.label);
    const image = tab.getAttribute("image") || state.image || "";
    const activeSpace = getActiveWorkspaceId();
    const lastAccessed =
      Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 ? tab.lastAccessed : now;

    return compactEntryIcons({
      id: Services.uuid.generateUUID().toString().slice(1, -1),
      url,
      title: tab.zenStaticLabel || tab.label || url,
      icon: isSafeIcon(image) ? image : "",
      workspaceId: copy ? activeSpace : tab.getAttribute("zen-workspace-id") || activeSpace,
      copy,
      pinned: !copy && !!tab.pinned,
      reason,
      archivedAt: now,
      lastAccessed,
      state,
    });
  }

  // --- Archiving & Restoring -------------------------------------------------

  function getLiveSplitMeta(tab) {
    const groups = window.gZenViewSplitter?._data;
    if (Array.isArray(groups)) {
      const group = groups.find(g => Array.isArray(g?.tabs) && g.tabs.includes(tab));
      if (group) {
        return {
          gridType:
            group.gridType === "vsep" || group.gridType === "hsep" || group.gridType === "grid"
              ? group.gridType
              : "grid",
          index: group.tabs.indexOf(tab),
        };
      }
    }
    return { gridType: "grid", index: -1 };
  }

  function attachSplitGroupMetadata(tabs, entries) {
    const byLiveGroup = new Map();
    for (let i = 0; i < tabs.length; i++) {
      if (entries[i].copy) {
        continue;
      }
      const liveGroupId = getSplitGroupId(tabs[i]);
      if (!liveGroupId) {
        continue;
      }
      if (!byLiveGroup.has(liveGroupId)) {
        byLiveGroup.set(liveGroupId, []);
      }
      byLiveGroup.get(liveGroupId).push({ tab: tabs[i], entry: entries[i], order: i });
    }
    for (const members of byLiveGroup.values()) {
      if (members.length < 2) {
        continue;
      }
      const splitGroupId = Services.uuid.generateUUID().toString().slice(1, -1);
      const enriched = members.map(item => ({ ...item, meta: getLiveSplitMeta(item.tab) }));
      enriched.sort((a, b) => {
        const ai = a.meta.index >= 0 ? a.meta.index : a.order;
        const bi = b.meta.index >= 0 ? b.meta.index : b.order;
        return ai - bi;
      });
      const gridType = enriched[0].meta.gridType || "grid";
      enriched.forEach((item, idx) => {
        item.entry.splitGroupId = splitGroupId;
        item.entry.splitGridType = gridType;
        item.entry.splitIndex = idx;
      });
    }
  }

  function filterValidAutoSplitGroups(
    tabs,
    skipAudible,
    {
      rejectBlank = false,
      excludedDomains = [],
      excludedUrls = [],
      protectedSyncIds = null,
      now = Date.now(),
    } = {}
  ) {
    const disqualifiedGroups = new Set();
    const kept = [];
    for (const tab of tabs) {
      const groupId = getSplitGroupId(tab);
      let eligible = isAutoArchivableTabState(tab, skipAudible, protectedSyncIds);
      if (eligible && (rejectBlank || excludedDomains?.length || excludedUrls?.length)) {
        const url = describeTab(tab, now, { skipAudible, protectedSyncIds }).url;
        if (rejectBlank && isBlankOrInternalUrl(url)) {
          eligible = false;
        }
        if (eligible && excludedDomains?.length && isUrlExcludedByDomain(url, excludedDomains)) {
          eligible = false;
        }
        if (eligible && excludedUrls?.length && isUrlExcludedByUrlList(url, excludedUrls)) {
          eligible = false;
        }
      }
      if (!eligible) {
        if (groupId) {
          disqualifiedGroups.add(groupId);
        }
        continue;
      }
      kept.push({ tab, groupId });
    }
    return kept
      .filter(({ groupId }) => !groupId || !disqualifiedGroups.has(groupId))
      .map(({ tab }) => tab);
  }

  function resolveLiveSyncedOwner(tab, cachedOwner = null) {
    if (!tab || tab._zenContentsVisible) {
      return null;
    }
    if (
      cachedOwner?.tab?._zenContentsVisible === true &&
      cachedOwner.tab.isConnected &&
      !cachedOwner.tab.closing &&
      !cachedOwner.tab.ownerGlobal?.closed &&
      !cachedOwner.tab.ownerGlobal?._zenClosingWindow
    ) {
      return cachedOwner;
    }
    return findSyncedOwnerForLocalTab(tab);
  }

  async function archiveReservedTabs(
    tabs,
    { reason, showToast, skipAudible, excludedDomains = [], excludedUrls = [], protectedSyncIds = null }
  ) {
    const ownerByTab = new Map();
    for (const tab of tabs) {
      const owner = findSyncedOwnerForLocalTab(tab);
      if (owner) {
        ownerByTab.set(tab, owner);
      }
    }

    const closing = tabs.filter(tab => !tab.hasAttribute("zen-essential"));
    if (reason === "manual" && closing.length) {
      const beforeUnloadByBrowser = new Map();
      for (const tab of closing) {
        const owner = resolveLiveSyncedOwner(tab, ownerByTab.get(tab));
        const targetBrowser = owner?.gBrowser ?? gBrowser;
        const targetTab = owner?.gBrowser ? owner.tab : tab;
        if (!beforeUnloadByBrowser.has(targetBrowser)) {
          beforeUnloadByBrowser.set(targetBrowser, []);
        }
        beforeUnloadByBrowser.get(targetBrowser).push(targetTab);
      }
      for (const [targetBrowser, targetTabs] of beforeUnloadByBrowser) {
        if (
          typeof targetBrowser?.runBeforeUnloadForTabs === "function" &&
          (await targetBrowser.runBeforeUnloadForTabs(targetTabs))
        ) {
          return [];
        }
      }
    }

    const selected = gBrowser.selectedTab;
    const now = Date.now();
    const resolvedOwnerByTab = new Map();
    let entries;

    try {
      await Promise.all(
        tabs.filter(canManualArchive).map(tab => {
          const owner = resolveLiveSyncedOwner(tab, ownerByTab.get(tab));
          if (owner) {
            return owner.flush();
          }
          return flusher && tab.linkedBrowser
            ? flusher.flush(tab.linkedBrowser).catch(() => {})
            : Promise.resolve();
        })
      );
      tabs =
        reason === "auto"
          ? filterValidAutoSplitGroups(tabs, skipAudible, {
              rejectBlank: true,
              excludedDomains,
              excludedUrls,
              protectedSyncIds,
              now,
            })
          : tabs.filter(canManualArchive);
      if (!tabs.length) {
        return [];
      }
      const built = [];
      const keptTabs = [];
      const failedGroups = new Set();
      for (const tab of tabs) {
        try {
          const owner = resolveLiveSyncedOwner(tab, ownerByTab.get(tab));
          let entry;
          if (owner) {
            resolvedOwnerByTab.set(tab, owner);
            entry = owner.buildEntry({ reason, now });
            if (entry.copy) {
              entry.workspaceId = getActiveWorkspaceId();
            }
            const localLastAccessed =
              Number.isFinite(tab.lastAccessed) && tab.lastAccessed > 0 ? tab.lastAccessed : 0;
            if (localLastAccessed > entry.lastAccessed) {
              entry.lastAccessed = localLastAccessed;
            }
          } else {
            entry = entryFromTab(tab, { reason, now });
          }
          built.push(entry);
          keptTabs.push(tab);
        } catch (e) {
          console.warn("Zen Tab Archive: skipped unrestorable tab", e);
          if (reason === "auto") {
            const groupId = getSplitGroupId(tab);
            if (groupId) {
              failedGroups.add(groupId);
            }
          }
        }
      }
      if (reason === "auto" && failedGroups.size) {
        const atomicEntries = [];
        const atomicTabs = [];
        for (let i = 0; i < keptTabs.length; i++) {
          const groupId = getSplitGroupId(keptTabs[i]);
          if (groupId && failedGroups.has(groupId)) {
            continue;
          }
          atomicTabs.push(keptTabs[i]);
          atomicEntries.push(built[i]);
        }
        tabs = atomicTabs;
        entries = atomicEntries;
      } else {
        tabs = keptTabs;
        entries = built;
      }
      if (!entries.length) {
        return [];
      }
      attachSplitGroupMetadata(tabs, entries);
      await store.add(entries);
    } catch (e) {
      console.error("Zen Tab Archive: could not save, tabs stay open", e);
      if (reason === "manual") {
        toast("zen-tab-archive-toast-failed", { timeout: 4000 });
      }
      return [];
    }

    const allowedAutoTabs =
      reason === "auto"
        ? new Set(
            filterValidAutoSplitGroups(tabs, skipAudible, {
              excludedDomains,
              excludedUrls,
              protectedSyncIds,
              now,
            })
          )
        : null;
    const canCloseNow = reason === "auto" ? tab => allowedAutoTabs.has(tab) : canManualArchive;
    const finalTabs = [];
    const finalEntries = [];
    const abortedIds = [];
    for (let i = 0; i < tabs.length; i++) {
      const tab = tabs[i];
      const entry = entries[i];
      if (entry.copy || canCloseNow(tab)) {
        finalTabs.push(tab);
        finalEntries.push(entry);
      } else {
        abortedIds.push(entry.id);
      }
    }
    if (abortedIds.length) {
      await store.remove(abortedIds).catch(console.error);
    }
    if (!finalEntries.length) {
      return [];
    }

    const toClose = finalTabs.filter((tab, index) => !finalEntries[index].copy && canCloseNow(tab));
    if (toClose.length) {
      const remoteCloseByBrowser = new Map();
      const localOwnedTabs = [];
      for (const tab of toClose) {
        if (protectedSyncIds && tab.id) {
          protectedSyncIds.add(tab.id);
        }
        notifiedPendingTabs.delete(tab);
        setTabPendingSeen(tab, false);
        const owner = resolveLiveSyncedOwner(tab, resolvedOwnerByTab.get(tab));
        if (owner?.gBrowser && owner.gBrowser !== gBrowser) {
          let batch = remoteCloseByBrowser.get(owner.gBrowser);
          if (!batch) {
            batch = { ownerTabs: [], localShells: [] };
            remoteCloseByBrowser.set(owner.gBrowser, batch);
          }
          batch.ownerTabs.push(owner.tab);
          batch.localShells.push(tab);
        } else {
          localOwnedTabs.push(tab);
        }
      }
      const closeOpts = {
        animate: reason === "manual",
        skipPermitUnload: true,
        skipSessionStore: true,
        closeWindowWithLastTab: false,
      };
      let closedRemoteBatch = false;
      for (const [ownerBrowser, { ownerTabs, localShells }] of remoteCloseByBrowser) {
        if (closedRemoteBatch) {
          // Drain ZenWindowSync.#eventHandlingContext.window between distinct windows
          // so TabClose events from the next window are not dropped as re-entrant.
          await new Promise(resolve => scheduleTimeout(resolve, 0));
        }
        const liveOwnerTabs = ownerTabs.filter(t => t?.isConnected && !t.closing);
        if (liveOwnerTabs.length) {
          ownerBrowser.removeTabs(liveOwnerTabs, closeOpts);
          closedRemoteBatch = true;
        }
        // Synchronously close local shells with closeWindowWithLastTab: false before
        // ZenWindowSync's async on_TabClose runs (which omits closeWindowWithLastTab: false).
        const liveLocalShells = localShells.filter(t => t?.isConnected && !t.closing);
        if (liveLocalShells.length) {
          gBrowser.removeTabs(liveLocalShells, closeOpts);
        }
      }
      const liveLocalOwned = localOwnedTabs.filter(t => t?.isConnected && !t.closing);
      if (liveLocalOwned.length) {
        if (closedRemoteBatch) {
          await new Promise(resolve => scheduleTimeout(resolve, 0));
        }
        gBrowser.removeTabs(liveLocalOwned, closeOpts);
      }
    }

    schedulePendingBucketRefresh();

    if (showToast) {
      const selectedIndex = finalTabs.indexOf(selected);
      const selectedId = selectedIndex >= 0 ? finalEntries[selectedIndex]?.id : null;
      const copies = finalEntries.filter(entry => entry.copy).map(entry => entry.id);
      const closed = finalEntries.filter(entry => !entry.copy).map(entry => entry.id);
      const select = toClose.includes(selected);
      const toastId =
        reason === "auto" ? "zen-tab-archive-toast-auto-archived" : "zen-tab-archive-toast-archived";

      toast(toastId, {
        l10nArgs: { tabCount: finalEntries.length },
        timeout: 5000,
        button: {
          id: `zen-tab-archive-toast-undo-${reason}`,
          labelId: "zen-tab-archive-toast-undo",
          errorToastId: "zen-tab-archive-toast-restore-failed",
          command: async () => {
            if (copies.length) {
              await store.remove(copies);
            }
            if (closed.length) {
              await store.restore(closed, {
                window,
                select,
                selectedId,
                removeEntry: true,
              });
            }
          },
        },
      });
    }

    return finalEntries;
  }

  async function archiveTabs(
    tabs,
    {
      reason = "manual",
      showToast = true,
      skipAudible = true,
      excludedDomains = [],
      excludedUrls = [],
      protectedSyncIds = null,
    } = {}
  ) {
    const check =
      reason === "auto"
        ? tab => isAutoArchivableTabState(tab, skipAudible, protectedSyncIds)
        : canManualArchive;
    tabs = [...new Set(tabs)].filter(tab => check(tab) && !archivingTabs.has(tab));
    if (!tabs.length) {
      return [];
    }
    for (const tab of tabs) {
      archivingTabs.add(tab);
    }
    try {
      return await archiveReservedTabs(tabs, {
        reason,
        showToast,
        skipAudible,
        excludedDomains,
        excludedUrls,
        protectedSyncIds,
      });
    } finally {
      for (const tab of tabs) {
        archivingTabs.delete(tab);
      }
    }
  }

  function archiveSelectedTabs() {
    const tabs = gBrowser.selectedTabs?.length ? gBrowser.selectedTabs : [gBrowser.selectedTab];
    return archiveTabs(tabs, { reason: "manual", showToast: true });
  }

  async function archiveAllUnpinnedInSpace(workspaceId) {
    const skipAudible = store.shouldSkipAudible();
    const excludedDomains = store.getExcludedDomains();
    const excludedUrls = store.getExcludedUrls();
    const syncedTabState = store.getSyncedTabState?.(window, { skipAudible }) ?? null;
    const protectedSyncIds = syncedTabState?.protectedSyncIds ?? null;
    const now = Date.now();
    const spaceTabs = allWindowTabs().filter(tab => {
      const wsId = tab.getAttribute("zen-workspace-id") || getActiveWorkspaceId();
      return wsId === workspaceId;
    });
    const eligible = filterValidAutoSplitGroups(spaceTabs, skipAudible, {
      rejectBlank: true,
      excludedDomains,
      excludedUrls,
      protectedSyncIds,
      now,
    });
    if (!eligible.length) {
      toast("zen-tab-archive-toast-none-unpinned", { timeout: 3000 });
      return [];
    }
    return archiveTabs(eligible, {
      reason: "manual",
      showToast: true,
      skipAudible,
      excludedDomains,
      excludedUrls,
      protectedSyncIds,
    });
  }

  function restoreOneEntry(entry, index, { targetWorkspaceId = null } = {}) {
    const state = structuredClone(entry.state);
    const workspaces = window.gZenWorkspaces;
    const preferredWorkspace = targetWorkspaceId || entry.workspaceId;
    const workspaceId = spaceById(preferredWorkspace)
      ? preferredWorkspace
      : workspaces?.activeWorkspace || preferredWorkspace;

    if (workspaceId) {
      state.zenWorkspace = workspaceId;
    }

    const tabGroup =
      !targetWorkspaceId && state.groupId
        ? gBrowser.tabGroups?.find(
            group =>
              String(group.id) === String(state.groupId) && !group.hasAttribute("split-view-group")
          )
        : undefined;
    if (!tabGroup) {
      delete state.groupId;
    }

    const userContextId = state.userContextId || 0;
    const activeWs = getActiveWorkspaceId();
    state.hidden = false;
    if (state.zenEssential) {
      state.zenEssential = false;
      state.pinned = false;
    }
    if (targetWorkspaceId && targetWorkspaceId !== entry.workspaceId) {
      delete state.zenDefaultUserContextId;
    }
    delete state.zenPinnedId;
    delete state.zenLiveFolderItemId;
    delete state.splitViewId;
    stripTransientExtData(state);
    if (typeof state.image === "string" && state.image.startsWith("page-icon:")) {
      delete state.image;
    }
    ensureHistory(state, entry.url, entry.title);

    const addTab = () =>
      gBrowser.addTrustedTab(null, {
        pinned: !!state.pinned,
        userContextId,
        skipLoad: true,
        skipRoute: true,
        skipAnimation: index > 0,
        tabGroup,
      });

    let tab;
    if (typeof workspaces?.getContextIdIfNeeded === "function") {
      const original = Object.getOwnPropertyDescriptor(workspaces, "getContextIdIfNeeded");
      workspaces.getContextIdIfNeeded = () => [userContextId, false, undefined];
      try {
        tab = addTab();
      } finally {
        if (original) {
          Object.defineProperty(workspaces, "getContextIdIfNeeded", original);
        } else {
          delete workspaces.getContextIdIfNeeded;
        }
      }
    } else {
      tab = addTab();
    }

    try {
      const now = Date.now();
      state.lastAccessed = now;
      if (workspaceId && workspaces?.moveTabToWorkspace) {
        workspaces.moveTabToWorkspace(tab, workspaceId);
      }
      SessionStore.setTabState(tab, state);
      if (
        !state.image &&
        isHttpUrl(entry.url) &&
        typeof window.PlacesUtils?.favicons?.getFaviconForPage === "function"
      ) {
        try {
          const uri = Services.io.newURI(entry.url);
          window.PlacesUtils.favicons
            .getFaviconForPage(uri)
            .then(favicon => {
              const iconSpec = favicon?.dataURI?.spec;
              if (
                iconSpec &&
                isSafeIcon(iconSpec) &&
                tab.isConnected &&
                !tab.closing &&
                !tab.getAttribute("image")
              ) {
                gBrowser.setIcon?.(tab, iconSpec);
              }
            })
            .catch(() => {});
        } catch {}
      }
      if (state.pinned && state._zenPinnedInitialState) {
        tab._zenPinnedInitialState = structuredClone(state._zenPinnedInitialState);
      }
      if (state.pinned && workspaceId && activeWs && workspaceId !== activeWs) {
        workspaces?.workspaceElement?.(activeWs)?.checkPinsExistence?.();
        workspaces?.workspaceElement?.(workspaceId)?.checkPinsExistence?.();
      }
      tab.updateLastAccessed?.();
      fallbackAccessTime.set(tab, now);
    } catch (e) {
      gBrowser.removeTab(tab, {
        animate: false,
        skipSessionStore: true,
        closeWindowWithLastTab: false,
      });
      throw e;
    }
    return tab;
  }

  async function selectTab(tab) {
    if (!tab?.isConnected) {
      return;
    }
    try {
      await window.gZenWorkspaces?.switchTabIfNeeded?.(tab);
    } catch (e) {
      console.error(e);
    }
    gBrowser.selectedTab = tab;
    window.focus?.();
  }

  async function restoreEntries(
    entries,
    {
      targetWorkspaceId = null,
      select = true,
      selectedId = null,
      keepLibraryOpen = false,
      restoreSplitViews = true,
    } = {}
  ) {
    const library = document.querySelector?.("zen-library");
    const restored = [];
    const openAll = () => {
      for (const [index, entry] of entries.entries()) {
        try {
          restored.push({ entry, tab: restoreOneEntry(entry, index, { targetWorkspaceId }) });
        } catch (e) {
          console.error("Zen Tab Archive: failed to restore entry", entry.url, e);
        }
      }
    };

    if (keepLibraryOpen && library?.keepOpenWhile) {
      library.keepOpenWhile(openAll);
    } else {
      openAll();
    }

    if (!restored.length) {
      throw new Error("Could not restore any archived tabs");
    }

    const target =
      (selectedId && restored.find(item => item.entry.id === selectedId)?.tab) || restored[0].tab;

    if (select && !keepLibraryOpen) {
      const Library = window.customElements?.get?.("zen-library");
      if (Library?.isLibraryOpen) {
        Library.close?.();
      }
      try {
        await window.gZenWorkspaces?.switchTabIfNeeded?.(target);
      } catch (e) {
        console.error(e);
      }
    }

    let activatedBySplit = false;
    if (restoreSplitViews && typeof window.gZenViewSplitter?.splitTabs === "function") {
      const maxSplitTabs = window.gZenViewSplitter.MAX_TABS || 4;
      for (const { gridType, items } of groupRestoredSplitTabs(restored)) {
        const groupTabs = items
          .map(item => item.tab)
          .filter(tab => tab?.isConnected && !tab.hidden);
        if (groupTabs.length < 2 || groupTabs.length > maxSplitTabs) {
          continue;
        }
        const allPinned = groupTabs.every(tab => tab.pinned);
        const nonePinned = groupTabs.every(tab => !tab.pinned);
        if (!allPinned && !nonePinned) {
          continue;
        }
        const ws = groupTabs[0].getAttribute("zen-workspace-id") || "";
        if (groupTabs.some(tab => (tab.getAttribute("zen-workspace-id") || "") !== ws)) {
          continue;
        }
        const activeIdx = groupTabs.indexOf(target);
        const shouldActivate = select && !keepLibraryOpen && activeIdx >= 0;
        try {
          const splitData = window.gZenViewSplitter.splitTabs(
            groupTabs,
            gridType,
            shouldActivate ? activeIdx : -1,
            { activate: shouldActivate }
          );
          if (shouldActivate && splitData) {
            activatedBySplit = true;
          }
        } catch (e) {
          console.warn("Zen Tab Archive: could not re-create split view", e);
        }
      }
    }

    if (select && !keepLibraryOpen) {
      if (activatedBySplit) {
        window.focus?.();
      } else {
        await selectTab(target);
      }
    }
    return restored.map(item => item.entry);
  }

  function restoreEntryWithPeers(
    entry,
    {
      splitView = false,
      select = true,
      targetWorkspaceId = null,
      keepLibraryOpen = false,
      removeEntry = undefined,
    } = {}
  ) {
    const peers = splitView ? getSplitGroupPeers(store.entries, entry) : [entry];
    return store
      .restore(
        peers.map(peer => peer.id),
        {
          window,
          targetWorkspaceId,
          select,
          selectedId: entry.id,
          keepLibraryOpen,
          removeEntry,
          restoreSplitViews: splitView && peers.length >= 2,
        }
      )
      .catch(e => {
        console.error("Zen Tab Archive: restore failed", e);
        toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 });
        return [];
      });
  }

  function getLastArchivedForActiveSpace() {
    return getLastArchivedBatch(store.entries, getActiveWorkspaceId());
  }

  async function reopenLastArchivedTab() {
    await store.load().catch(() => {});
    const batch = getLastArchivedForActiveSpace();
    if (!batch.length) {
      return [];
    }
    return store
      .restore(
        batch.map(entry => entry.id),
        {
          window,
          select: true,
          selectedId: batch[0].id,
          restoreSplitViews: batch.length >= 2,
        }
      )
      .catch(e => {
        console.error("Zen Tab Archive: reopen last archived failed", e);
        toast("zen-tab-archive-toast-restore-failed", { timeout: 4000 });
        return [];
      });
  }

  // --- Pending Bucket & Activity ---------------------------------------------

  function computePendingCandidates({
    now = Date.now(),
    thresholdMs,
    getThresholdMs = desc => store.getEffectiveThresholdMs(desc.workspaceId),
    skipAudible = store.shouldSkipAudible(),
    excludedDomains = store.getExcludedDomains(),
    excludedUrls = store.getExcludedUrls(),
    protectedSyncIds = null,
    syncedTabState = undefined,
  } = {}) {
    const resolvedSyncedState =
      syncedTabState !== undefined
        ? syncedTabState
        : protectedSyncIds
          ? null
          : store.getSyncedTabState?.(window, { skipAudible }) ?? null;
    const effectiveProtected = protectedSyncIds || resolvedSyncedState?.protectedSyncIds || null;
    const descriptors = allWindowTabs().map(tab =>
      describeTab(tab, now, {
        thresholdMs,
        getThresholdMs,
        skipAudible,
        protectedSyncIds: effectiveProtected,
        syncedTabState: resolvedSyncedState,
      })
    );
    return selectAutoArchiveCandidates(descriptors, {
      now,
      thresholdMs,
      getThresholdMs,
      skipAudible,
      excludedDomains,
      excludedUrls,
    });
  }

  function clearPendingBucketUI() {
    pendingDescriptors = [];
    hidePendingToast();
    pendingPanelController?.close?.();
    for (const section of document.querySelectorAll?.(
      ".zen-workspace-pinned-tabs-section:not([zen-library-copy])"
    ) ?? []) {
      section.removeAttribute("zen-tab-archive-has-pending");
      const btn = section.querySelector(".zen-tab-archive-pending-button");
      if (btn) {
        btn.hidden = true;
        btn.removeAttribute("open");
        btn.removeAttribute("expanded");
        btn.removeAttribute("has-unseen");
      }
    }
  }

  function syncPendingSeparatorButtons(descriptors = pendingDescriptors) {
    const countsBySpace = countPendingByWorkspace(descriptors);
    const unseenSpaces = new Set();
    for (const desc of descriptors) {
      if (desc?.tab && !isTabPendingSeen(desc.tab, desc.lastAccessed)) {
        unseenSpaces.add(desc.workspaceId || "");
      }
    }
    for (const section of document.querySelectorAll?.(
      ".zen-workspace-pinned-tabs-section[zen-workspace-id]:not([zen-library-copy])"
    ) ?? []) {
      const wsId = section.getAttribute("zen-workspace-id") || "";
      const count = countsBySpace.get(wsId) || 0;
      const hasUnseen = unseenSpaces.has(wsId);
      const separator = section.querySelector(".pinned-tabs-container-separator");
      if (!separator) {
        continue;
      }
      let btn = separator.querySelector(".zen-tab-archive-pending-button");
      if (count > 0) {
        if (!btn) {
          const icon = el("html:img", {
            class: "zen-tab-archive-pending-icon",
            src: `${zenIcons}selectable/inbox.svg`,
            alt: "",
          });
          const iconDot = el("html:span", { class: "zen-tab-archive-pending-dot-icon" });
          const iconWrap = el("html:span", { class: "zen-tab-archive-pending-icon-wrap" }, [
            icon,
            iconDot,
          ]);
          const countEl = el("html:span", {
            class: "zen-tab-archive-pending-num",
            text: String(count),
          });
          const suffixInner = el("html:span", {
            class: "zen-tab-archive-pending-suffix-inner",
            "data-l10n-id": "zen-tab-archive-pending-button-suffix",
          });
          const suffixClip = el("html:span", { class: "zen-tab-archive-pending-suffix-clip" }, [
            suffixInner,
          ]);
          const suffixEl = el("html:span", { class: "zen-tab-archive-pending-suffix" }, [
            suffixClip,
          ]);
          btn = el(
            "html:button",
            {
              type: "button",
              class: "zen-tab-archive-pending-button",
              "data-l10n-id": "zen-tab-archive-pending-button",
              "data-l10n-args": JSON.stringify({ tabCount: count }),
            },
            [iconWrap, countEl, suffixEl]
          );
          btn.addEventListener("click", () => {
            pendingPanelController?.toggle(btn, btn.dataset.workspaceId || "");
          });

          let hoverTimer = null;
          const clearHoverTimer = () => {
            if (hoverTimer) {
              cancelTimeout(hoverTimer);
              hoverTimer = null;
            }
          };
          const onSeparatorLeave = () => {
            clearHoverTimer();
            if (btn.hasAttribute("open")) {
              return;
            }
            btn.removeAttribute("expanded");
          };
          btn.addEventListener("mouseenter", () => {
            clearHoverTimer();
            if (btn.hasAttribute("expanded") || btn.hasAttribute("open")) {
              return;
            }
            const delay = Math.max(0, Services?.prefs?.getIntPref?.("ui.tooltip.delay_ms", 500) ?? 500);
            hoverTimer = scheduleTimeout(() => {
              hoverTimer = null;
              if (btn.isConnected && btn.matches(":hover") && !btn.hasAttribute("open")) {
                btn.setAttribute("expanded", "true");
              }
            }, delay);
          });
          btn.addEventListener("mouseleave", event => {
            clearHoverTimer();
            if (!btn.hasAttribute("expanded") || btn.hasAttribute("open")) {
              return;
            }
            if (event.relatedTarget && separator.contains(event.relatedTarget)) {
              return;
            }
            btn.removeAttribute("expanded");
          });
          separator.addEventListener("mouseleave", onSeparatorLeave);
          onCleanup(() => {
            clearHoverTimer();
            separator.removeEventListener("mouseleave", onSeparatorLeave);
          });

          separator.appendChild(btn);
        }
        const countStr = String(count);
        const countChanged = btn.dataset.count !== countStr;
        if (!section.hasAttribute("zen-tab-archive-has-pending")) {
          section.setAttribute("zen-tab-archive-has-pending", "true");
        }
        if (btn.hidden) {
          btn.hidden = false;
        }
        if (btn.dataset.workspaceId !== wsId) {
          btn.dataset.workspaceId = wsId;
        }
        if (btn.hasAttribute("has-unseen") !== hasUnseen) {
          if (hasUnseen) {
            btn.setAttribute("has-unseen", "true");
          } else {
            btn.removeAttribute("has-unseen");
          }
        }
        if (countChanged) {
          btn.dataset.count = countStr;
          const countEl = btn.querySelector(".zen-tab-archive-pending-num");
          if (countEl && countEl.textContent !== countStr) {
            countEl.textContent = countStr;
          }
          document.l10n?.setAttributes(btn, "zen-tab-archive-pending-button", { tabCount: count });
        }
      } else {
        if (section.hasAttribute("zen-tab-archive-has-pending")) {
          section.removeAttribute("zen-tab-archive-has-pending");
        }
        if (btn && !btn.hidden) {
          btn.hidden = true;
          btn.removeAttribute("open");
          btn.removeAttribute("expanded");
          btn.removeAttribute("has-unseen");
        }
      }
    }
  }

  function showPendingReadyToast(newlyPendingTabs) {
    if (!newlyPendingTabs.length || !store.shouldShowAutoToast()) {
      return;
    }
    const batchTabs = [...newlyPendingTabs];
    toast("zen-tab-archive-toast-pending", {
      l10nArgs: { tabCount: batchTabs.length },
      timeout: 8000,
      button: {
        id: "zen-tab-archive-toast-pending-review",
        labelId: "zen-tab-archive-toast-review",
        command: event => {
          const toastEl = event?.currentTarget?.closest?.(".zen-toast") || null;
          pendingPanelController?.openFromToast(toastEl);
        },
      },
      extraButtons: [
        {
          id: "zen-tab-archive-toast-pending-delay",
          labelId: "zen-tab-archive-toast-delay",
          command: () => {
            snoozeTabs(batchTabs, MS.h, { showFeedback: true });
          },
        },
        {
          id: "zen-tab-archive-toast-pending-keep",
          labelId: "zen-tab-archive-toast-keep",
          command: () => {
            keepTabsOpen(batchTabs, { showFeedback: true });
          },
        },
      ],
    });
  }

  function isTabStillTimeDue(tab, now, syncedTabState = null) {
    if (
      !tab?.isConnected ||
      tab.ownerDocument !== document ||
      tab.closing ||
      tab.selected ||
      tab === gBrowser?.selectedTab ||
      tab.pinned ||
      tab.hasAttribute("zen-essential") ||
      tab.group?.isZenFolder ||
      tab.closest?.("zen-folder") ||
      tab.hasAttribute("zen-live-folder-item-id") ||
      isTabManuallyExcluded(tab)
    ) {
      return false;
    }
    const wsId = tab.getAttribute("zen-workspace-id") || getActiveWorkspaceId();
    const threshold = store.getEffectiveThresholdMs(wsId);
    if (typeof threshold !== "number" || !Number.isFinite(threshold) || threshold <= 0) {
      return false;
    }
    const syncedLast = tab.id ? syncedTabState?.lastAccessedBySyncId?.get(tab.id) || 0 : 0;
    const effectiveLast = Math.max(getEffectiveLastAccessed(tab, now), syncedLast);
    if (!(effectiveLast > 0)) {
      return false;
    }
    const syncedSnoozed = tab.id ? syncedTabState?.snoozedUntilBySyncId?.get(tab.id) || 0 : 0;
    const snoozedUntil = Math.max(getTabSnoozedUntil(tab), syncedSnoozed);
    return now >= Math.max(effectiveLast + threshold, snoozedUntil);
  }

  function refreshPendingBucket({
    notifyNew = false,
    candidates = null,
    markAllSeen = false,
    syncedTabState = undefined,
  } = {}) {
    if (isTornDown() || isPrivate) {
      return [];
    }
    if (!store.isAutoArchiveEnabled() || !store.shouldAskBeforeArchive()) {
      clearPendingBucketUI();
      return [];
    }

    const now = Date.now();
    const resolvedSyncedState =
      syncedTabState !== undefined
        ? syncedTabState
        : store.getSyncedTabState?.(window, { skipAudible: store.shouldSkipAudible() }) ?? null;

    // Mirror newer keptAt timestamps from peer synced windows so a late-registered
    // window persists them before the peer window closes.
    const syncedKeptAt = resolvedSyncedState?.keptAtBySyncId;
    if (syncedKeptAt?.size) {
      for (const tab of allWindowTabs()) {
        if (!tab?.id || tab.pinned) {
          continue;
        }
        const remoteKept = syncedKeptAt.get(tab.id) || 0;
        if (remoteKept > getTabKeptAt(tab) && remoteKept > (tab.lastAccessed || 0)) {
          setTabKeptAt(tab, remoteKept);
        }
      }
    }

    const next =
      candidates ?? computePendingCandidates({ now, syncedTabState: resolvedSyncedState });
    const nextTabSet = new Set(next.map(desc => desc.tab));
    for (const prev of pendingDescriptors) {
      if (!nextTabSet.has(prev.tab) && !isTabStillTimeDue(prev.tab, now, resolvedSyncedState)) {
        notifiedPendingTabs.delete(prev.tab);
        setTabPendingSeen(prev.tab, false);
      }
    }
    pendingDescriptors = next;

    const syncedSeenBySyncId = resolvedSyncedState?.seenPendingBySyncId;
    if (syncedSeenBySyncId?.size) {
      for (const desc of pendingDescriptors) {
        if (!desc?.tab?.id) {
          continue;
        }
        const remoteSeenAt = syncedSeenBySyncId.get(desc.tab.id) || 0;
        if (remoteSeenAt > 0 && remoteSeenAt >= Math.round(desc.lastAccessed || 0)) {
          setTabPendingSeen(desc.tab, true, remoteSeenAt);
        }
      }
    }

    if (markAllSeen) {
      markPendingTabsSeen(
        pendingDescriptors.map(desc => desc.tab),
        { syncUI: false }
      );
    }

    syncPendingSeparatorButtons(pendingDescriptors);
    pendingPanelController?.refreshIfOpen();

    if (!pendingDescriptors.length) {
      hidePendingToast();
      return [];
    }

    if (notifyNew && !pendingPanelController?.isOpen()) {
      const newlyPending = [];
      for (const desc of pendingDescriptors) {
        if (!notifiedPendingTabs.has(desc.tab)) {
          notifiedPendingTabs.add(desc.tab);
          newlyPending.push(desc.tab);
        }
      }
      if (newlyPending.length) {
        showPendingReadyToast(newlyPending);
      }
    } else {
      for (const desc of pendingDescriptors) {
        notifiedPendingTabs.add(desc.tab);
      }
    }

    return pendingDescriptors;
  }

  function schedulePendingBucketRefresh(delayMs = 150) {
    if (isTornDown() || isPrivate) {
      return;
    }
    if (pendingRefreshTimer) {
      cancelTimeout(pendingRefreshTimer);
    }
    pendingRefreshTimer = scheduleTimeout(() => {
      pendingRefreshTimer = null;
      refreshPendingBucket({ notifyNew: false });
    }, delayMs);
  }

  function deferCandidatesOwnedByOtherWindow(candidates, ownedByOtherSyncIds) {
    if (!ownedByOtherSyncIds?.size || !candidates.length) {
      return candidates;
    }
    const groupsWithLocalOwner = new Set();
    const groupsWithRemoteOwner = new Set();
    for (const desc of candidates) {
      if (desc.splitGroupId === null) {
        continue;
      }
      if (desc.tab?._zenContentsVisible) {
        groupsWithLocalOwner.add(desc.splitGroupId);
      } else if (desc.tab?.id && ownedByOtherSyncIds.has(desc.tab.id)) {
        groupsWithRemoteOwner.add(desc.splitGroupId);
      }
    }
    return candidates.filter(desc => {
      if (desc.splitGroupId !== null) {
        return !(
          groupsWithRemoteOwner.has(desc.splitGroupId) &&
          !groupsWithLocalOwner.has(desc.splitGroupId)
        );
      }
      return !(
        !desc.tab?._zenContentsVisible &&
        desc.tab?.id &&
        ownedByOtherSyncIds.has(desc.tab.id)
      );
    });
  }

  async function scanAndArchive({
    thresholdMs,
    getThresholdMs,
    skipAudible,
    excludedDomains = [],
    excludedUrls = [],
    protectedSyncIds = null,
    syncedTabState = undefined,
    showToast,
    askBeforeArchive = false,
  }) {
    const resolvedSyncedState =
      syncedTabState !== undefined
        ? syncedTabState
        : protectedSyncIds
          ? null
          : store.getSyncedTabState?.(window, { skipAudible }) ?? null;
    const candidates = computePendingCandidates({
      now: Date.now(),
      thresholdMs,
      getThresholdMs,
      skipAudible,
      excludedDomains,
      excludedUrls,
      protectedSyncIds,
      syncedTabState: resolvedSyncedState,
    });
    if (askBeforeArchive) {
      refreshPendingBucket({
        notifyNew: showToast,
        candidates,
        syncedTabState: resolvedSyncedState,
      });
      return [];
    }
    if (!store.shouldAskBeforeArchive() && pendingDescriptors.length) {
      clearPendingBucketUI();
    }
    const ownedCandidates = deferCandidatesOwnedByOtherWindow(
      candidates,
      resolvedSyncedState?.ownedByOtherSyncIds
    );
    if (!ownedCandidates.length) {
      return [];
    }
    const archived = await archiveTabs(
      ownedCandidates.map(desc => desc.tab),
      { reason: "auto", showToast, skipAudible, excludedDomains, excludedUrls, protectedSyncIds }
    );
    if (store.shouldAskBeforeArchive()) {
      refreshPendingBucket({ notifyNew: false });
    }
    return archived;
  }

  function getTabAutoArchiveRemainingMs(tab) {
    const now = Date.now();
    const skipAudible = store.shouldSkipAudible();
    const excludedDomains = store.getExcludedDomains();
    const excludedUrls = store.getExcludedUrls();
    const syncedTabState = store.getSyncedTabState?.(window, { skipAudible }) ?? null;
    const getThresholdMs = desc => store.getEffectiveThresholdMs(desc.workspaceId);
    const targetDesc = describeTab(tab, now, { skipAudible, syncedTabState });
    let peers = [targetDesc];
    if (targetDesc.splitGroupId !== null) {
      peers = allWindowTabs()
        .filter(other => other === tab || getSplitGroupId(other) === targetDesc.splitGroupId)
        .map(other =>
          other === tab ? targetDesc : describeTab(other, now, { skipAudible, syncedTabState })
        );
    }
    return computeAutoArchiveRemainingMs(targetDesc, peers, {
      now,
      getThresholdMs,
      skipAudible,
      excludedDomains,
      excludedUrls,
    });
  }

  function touchTabActivity(tab) {
    if (isTornDown() || tab?.localName !== "tab") {
      return;
    }
    const now = Date.now();
    fallbackAccessTime.set(tab, now);
    if (getTabKeptAt(tab) > 0) {
      setTabKeptAt(tab, 0);
    }
    const snoozed = getTabSnoozedUntil(tab);
    if (snoozed > 0) {
      const wsId = tab.getAttribute("zen-workspace-id") || getActiveWorkspaceId();
      const threshold = store.getEffectiveThresholdMs(wsId);
      if (threshold === null || snoozed <= now + threshold) {
        setTabSnoozedUntil(tab, 0);
      }
    }
    notifiedPendingTabs.delete(tab);
    setTabPendingSeen(tab, false);
    if (tab.id && !tab.pinned) {
      store.propagateSyncedTabState?.(window, [
        {
          syncId: tab.id,
          lastAccessed: now,
          keptAt: 0,
          snoozedUntil: 0,
          clearPending: true,
        },
      ]);
    }
    if (store.shouldAskBeforeArchive()) {
      schedulePendingBucketRefresh();
    }
  }

  function clearTabPendingTracking(tab) {
    if (isTornDown() || tab?.localName !== "tab") {
      return;
    }
    notifiedPendingTabs.delete(tab);
    setTabPendingSeen(tab, false);
    if (store.shouldAskBeforeArchive()) {
      schedulePendingBucketRefresh();
    }
  }

  function bindPendingPanel(controller) {
    pendingPanelController = controller;
    onCleanup(() => {
      if (pendingRefreshTimer) {
        cancelTimeout(pendingRefreshTimer);
        pendingRefreshTimer = null;
      }
      clearPendingBucketUI();
      for (const btn of document.querySelectorAll?.(".zen-tab-archive-pending-button") ?? []) {
        btn.remove();
      }
      if (pendingPanelController === controller) {
        pendingPanelController = null;
      }
      controller?.destroy?.();
    });
  }

  function readSortPref() {
    return Services?.prefs?.getStringPref?.(PREF + "pending-sort", "newest") ?? "newest";
  }

  function writeSortPref(mode) {
    Services?.prefs?.setStringPref?.(PREF + "pending-sort", mode);
  }

  return {
    zenIcons,
    el,
    setMenuChecked,
    fmt,
    startOfDay,
    archivedDayTitle,
    relativeAgeText,
    formatDuration,
    hostOf,
    spaces,
    spaceById,
    getActiveWorkspaceId,
    allWindowTabs,
    getPendingSpaceFilter,
    setPendingSpaceFilter,
    toast,
    saveFailed,
    hidePendingToast,
    canManualArchive,
    isGlanceParentTab,
    canExcludeTabFromAutoArchive,
    getTabUrlForExclusion,
    syncUrlDomainExclusionItems,
    toggleUrlExclusion,
    toggleDomainExclusion,
    isTabManuallyExcluded,
    setTabsExcluded,
    expandTabsWithSplitPeers,
    getLiveSplitGroupTabs,
    getTabAutoArchiveRemainingMs,
    isSpaceLocked,
    hasActiveWebRTC,
    isUnpinnedSyncedWindow,
    getSyncedTabStates,
    getProtectedSyncIds,
    applySyncedTabState,
    findSyncedOwner,
    keepTabsOpen,
    snoozeTabs,
    promptCustomDelay,
    pinPendingTab,
    archiveTabs,
    archiveSelectedTabs,
    archiveAllUnpinnedInSpace,
    restoreEntries,
    restoreEntryWithPeers,
    selectTab,
    getLastArchivedForActiveSpace,
    reopenLastArchivedTab,
    getPendingDescriptors: () => pendingDescriptors,
    getSeenPendingTabs: () => ({
      has: tab => isTabPendingSeen(tab),
      add: tab => setTabPendingSeen(tab, true),
      delete: tab => setTabPendingSeen(tab, false),
    }),
    isTabPendingSeen,
    markPendingTabsSeen,
    syncPendingSeparatorButtons,
    clearPendingBucketUI,
    refreshPendingBucket,
    schedulePendingBucketRefresh,
    scanAndArchive,
    touchTabActivity,
    clearTabPendingTracking,
    bindPendingPanel,
    openPendingReview: () => pendingPanelController?.openFromToast(),
    readSortPref,
    writeSortPref,
  };
}
