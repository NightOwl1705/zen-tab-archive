import assert from "node:assert/strict";
import test from "node:test";

import { MS } from "../src/resources/zen-tab-archive/ArchiveLogic.mjs";
import { createTabEngine } from "../src/resources/zen-tab-archive/TabEngine.mjs";

function createTabEngineHarness({
  spaces = [
    { uuid: "ws-a", name: "Work" },
    { uuid: "ws-b", name: "Personal" },
  ],
  activeWorkspace = "ws-a",
  lockedSpaces = new Set(),
  webrtcBrowsers = new Set(),
  peerConnBrowsers = new Set(),
  splitGroups = [],
} = {}) {
  const customValues = new WeakMap();
  const tabStates = new WeakMap();
  const removedTabs = [];
  const addedEntries = [];
  const splitCalls = [];
  const checkPinsCalls = [];
  const cleanups = [];
  let uuidSeq = 0;

  const document = {
    documentElement: {
      hasAttribute: () => false,
    },
    l10n: {
      setAttributes() {},
      formatValues: async keys => keys,
    },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => [],
    createElementNS: (_ns, tag) => ({
      tagName: tag,
      attrs: new Map(),
      children: [],
      setAttribute(k, v) {
        this.attrs.set(k, String(v));
      },
      removeAttribute(k) {
        this.attrs.delete(k);
      },
      append(...nodes) {
        this.children.push(...nodes);
      },
      addEventListener() {},
      remove() {},
    }),
  };

  function makeTab({
    id,
    url = "https://example.com",
    title = "Example",
    workspaceId = "ws-a",
    selected = false,
    pinned = false,
    lastAccessed = Date.now() - 24 * MS.h,
    extraState = {},
  }) {
    const attrs = new Map([["zen-workspace-id", workspaceId]]);
    const browser = {
      currentURI: { spec: url },
      zenModeActive: false,
      browsingContext: {
        currentWindowGlobal: {
          hasActivePeerConnections: () => peerConnBrowsers.has(browser),
        },
      },
    };
    const tab = {
      id,
      localName: "tab",
      label: title,
      isConnected: true,
      ownerDocument: document,
      closing: false,
      selected,
      pinned,
      hidden: false,
      undiscardable: false,
      soundPlaying: false,
      pictureinpicture: false,
      lastAccessed,
      linkedBrowser: browser,
      getAttribute: k => (attrs.has(k) ? attrs.get(k) : null),
      setAttribute: (k, v) => attrs.set(k, String(v)),
      hasAttribute: k => attrs.has(k),
      removeAttribute: k => attrs.delete(k),
      updateLastAccessed() {},
      closest: () => null,
    };
    tabStates.set(tab, {
      entries: [{ url, title }],
      index: 1,
      userContextId: 0,
      zenSyncId: id,
      zenPinnedId: pinned ? `pin-${id}` : undefined,
      zenLiveFolderItemId: extraState.zenLiveFolderItemId,
      splitViewId: extraState.splitViewId,
      image: extraState.image,
      ...extraState,
    });
    return tab;
  }

  const tabs = [];
  const gBrowser = {
    tabs,
    selectedTab: null,
    selectedTabs: [],
    tabGroups: [],
    runBeforeUnloadForTabs: async () => false,
    removeTabs(list) {
      for (const tab of list) {
        removedTabs.push(tab);
        const idx = tabs.indexOf(tab);
        if (idx >= 0) {
          tabs.splice(idx, 1);
        }
        tab.isConnected = false;
      }
    },
    removeTab(tab) {
      gBrowser.removeTabs([tab]);
    },
    addTrustedTab(_url, opts = {}) {
      // Simulate Zen's addTab invoking getContextIdIfNeeded
      const [ctxId, isDefault] = window.gZenWorkspaces.getContextIdIfNeeded(
        opts.userContextId || 0
      );
      const tab = makeTab({
        id: `restored-${tabs.length + 1}`,
        url: "about:blank",
        title: "",
        workspaceId: activeWorkspace,
        pinned: !!opts.pinned,
        lastAccessed: Date.now(),
      });
      if (isDefault) {
        tab.setAttribute("zenDefaultUserContextId", "true");
      }
      tab._ctxId = ctxId;
      tabs.push(tab);
      return tab;
    },
  };

  const SessionStore = {
    getCustomTabValue(tab, key) {
      return customValues.get(tab)?.get(key) ?? "";
    },
    setCustomTabValue(tab, key, val) {
      if (!customValues.has(tab)) {
        customValues.set(tab, new Map());
      }
      customValues.get(tab).set(key, String(val));
    },
    deleteCustomTabValue(tab, key) {
      customValues.get(tab)?.delete(key);
    },
    getTabState(tab) {
      return JSON.stringify(tabStates.get(tab) || { entries: [] });
    },
    setTabState(tab, state) {
      // Match upstream Firefox/Zen: SessionStore.setTabState does NOT restore _zenPinnedInitialState.
      tabStates.set(tab, state);
      tab.pinned = !!state.pinned;
      if (state.zenWorkspace) {
        tab.setAttribute("zen-workspace-id", state.zenWorkspace);
      }
    },
  };

  const Services = {
    locale: { appLocaleAsBCP47: "en-US" },
    uuid: {
      generateUUID: () => ({ toString: () => `{uuid-${++uuidSeq}}` }),
    },
    io: {
      newURI: url => {
        const u = new URL(url);
        return { spec: u.href, scheme: u.protocol.slice(0, -1), displayHost: u.hostname };
      },
    },
    prefs: {
      getStringPref: (_k, fb) => fb,
      setStringPref() {},
      getIntPref: (_k, fb) => fb,
    },
  };

  const window = {
    gBrowser,
    gZenWorkspaces: {
      activeWorkspace,
      getWorkspaces: () => spaces,
      get allStoredTabs() {
        return tabs;
      },
      isSpaceLocked: wsId => lockedSpaces.has(wsId),
      shouldForceContainerTabsToWorkspace: false,
      getContextIdIfNeeded(ctxId) {
        // Upstream Zen returns [ctxId, true, undefined] when ctxId matches active Space default
        return [ctxId, true, undefined];
      },
      moveTabToWorkspace(tab, wsId) {
        tab.setAttribute("zen-workspace-id", wsId);
      },
      workspaceElement: wsId => ({
        checkPinsExistence() {
          checkPinsCalls.push(wsId);
        },
      }),
      switchTabIfNeeded: async () => {},
    },
    gZenViewSplitter: {
      MAX_TABS: 4,
      _data: splitGroups,
      splitTabs(groupTabs, gridType, activeIdx, opts) {
        splitCalls.push({ groupTabs, gridType, activeIdx, opts });
        return { tabs: groupTabs, gridType };
      },
    },
    webrtcUI: {
      browserHasStreams: browser => webrtcBrowsers.has(browser),
    },
    gZenUIManager: {
      showToast: async () => {},
      hideToast() {},
    },
    focus() {},
  };

  const store = {
    prefBranch: "zen.tab-archive.",
    entries: [],
    isAutoArchiveEnabled: () => true,
    shouldAskBeforeArchive: () => false,
    shouldSkipAudible: () => true,
    shouldShowAutoToast: () => false,
    getExcludedDomains: () => [],
    getExcludedUrls: () => [],
    getThresholdMs: () => 12 * MS.h,
    getEffectiveThresholdMs: () => 12 * MS.h,
    async add(entries) {
      addedEntries.push(...entries);
      store.entries.unshift(...entries);
    },
    async remove(ids) {
      const set = new Set(ids);
      store.entries = store.entries.filter(e => !set.has(e.id));
      return [];
    },
    async restore() {
      return [];
    },
  };

  let tornDown = false;
  const engine = createTabEngine({
    window,
    document,
    store,
    onCleanup: fn => cleanups.push(fn),
    isTornDown: () => tornDown,
    Services,
    SessionStore,
    gBrowser,
    flusher: null,
  });

  return {
    engine,
    window,
    document,
    store,
    tabs,
    makeTab,
    tabStates,
    removedTabs,
    addedEntries,
    splitCalls,
    checkPinsCalls,
    cleanups,
    webrtcBrowsers,
    peerConnBrowsers,
    setTornDown: v => {
      tornDown = v;
    },
  };
}

test("TabEngine setTabsExcluded expands split peers atomically", () => {
  const splitGroups = [];
  const h = createTabEngineHarness({ splitGroups });
  const t1 = h.makeTab({ id: "s1", url: "https://a.example" });
  const t2 = h.makeTab({ id: "s2", url: "https://b.example" });
  h.tabs.push(t1, t2);
  splitGroups.push({ groupId: 1, gridType: "vsep", tabs: [t1, t2] });

  // Excluding only t1 must exclude both t1 and t2
  assert.equal(h.engine.setTabsExcluded([t1], undefined, { showFeedback: false }), 2);
  assert.equal(h.engine.isTabManuallyExcluded(t1), true);
  assert.equal(h.engine.isTabManuallyExcluded(t2), true);

  // Toggling via t2 unexcludes both
  assert.equal(h.engine.setTabsExcluded([t2], undefined, { showFeedback: false }), 2);
  assert.equal(h.engine.isTabManuallyExcluded(t1), false);
  assert.equal(h.engine.isTabManuallyExcluded(t2), false);
});

test("TabEngine protects Space Lock, WebRTC, and cross-window sync IDs, and scrubs serialized Zen state", async () => {
  const lockedSpaces = new Set(["ws-locked"]);
  const h = createTabEngineHarness({
    spaces: [
      { uuid: "ws-a", name: "Work" },
      { uuid: "ws-locked", name: "Vault" },
    ],
    lockedSpaces,
  });

  const activeTab = h.makeTab({ id: "sync-active", url: "https://active.example", selected: true });
  const lockedTab = h.makeTab({
    id: "sync-locked",
    url: "https://secret.example",
    workspaceId: "ws-locked",
  });
  const webrtcTab = h.makeTab({ id: "sync-rtc", url: "https://meet.example" });
  const peerConnTab = h.makeTab({ id: "sync-peer", url: "https://call.example" });
  const otherWinTab = h.makeTab({ id: "sync-other-win", url: "https://other.example" });
  const eligibleTab = h.makeTab({
    id: "sync-idle",
    url: "https://idle.example",
    extraState: {
      zenPinnedId: "stale-pin-id",
      zenLiveFolderItemId: "lf-1",
      splitViewId: "ff-split-1",
      image: "javascript:alert(1)",
    },
  });

  h.window.gBrowser.selectedTab = activeTab;
  h.webrtcBrowsers.add(webrtcTab.linkedBrowser);
  h.peerConnBrowsers.add(peerConnTab.linkedBrowser);
  h.tabs.push(activeTab, lockedTab, webrtcTab, peerConnTab, otherWinTab, eligibleTab);

  // getProtectedSyncIds reports selected + WebRTC + peerConnection tabs
  const ownProtected = new Set(h.engine.getProtectedSyncIds({ skipAudible: true }));
  assert.equal(ownProtected.has("sync-active"), true);
  assert.equal(ownProtected.has("sync-rtc"), true);
  assert.equal(ownProtected.has("sync-peer"), true);
  assert.equal(ownProtected.has("sync-idle"), false);

  const protectedSyncIds = new Set(["sync-other-win"]);
  const archived = await h.engine.scanAndArchive({
    getThresholdMs: () => 12 * MS.h,
    skipAudible: true,
    protectedSyncIds,
    showToast: false,
  });

  assert.equal(archived.length, 1);
  assert.equal(archived[0].url, "https://idle.example");
  // Sync ID of newly archived tab is added to protectedSyncIds so other synced windows skip it
  assert.equal(protectedSyncIds.has("sync-idle"), true);
  // Transient/unsafe Zen state fields are scrubbed cleanly
  assert.equal(archived[0].state.zenSyncId, null);
  assert.equal("zenPinnedId" in archived[0].state, false);
  assert.equal("zenLiveFolderItemId" in archived[0].state, false);
  assert.equal("splitViewId" in archived[0].state, false);
  assert.equal("image" in archived[0].state, false);
});

test("TabEngine restoreEntries preserves _zenPinnedInitialState, calls checkPinsExistence, and guards mixed-pin splits", async () => {
  const h = createTabEngineHarness({ activeWorkspace: "ws-a" });
  const pinInitial = { entry: { url: "https://home.example", title: "Home" } };

  // 1. Pinned tab restored into inactive Space ws-b
  await h.engine.restoreEntries(
    [
      {
        id: "e-pin",
        url: "https://home.example/sub",
        title: "Sub",
        workspaceId: "ws-a",
        pinned: true,
        state: {
          pinned: true,
          zenDefaultUserContextId: true,
          _zenPinnedInitialState: pinInitial,
          entries: [{ url: "https://home.example/sub", title: "Sub" }],
          index: 1,
        },
      },
    ],
    { targetWorkspaceId: "ws-b", select: false, keepLibraryOpen: true }
  );

  const restoredPin = h.tabs[0];
  assert.deepEqual(restoredPin._zenPinnedInitialState, pinInitial);
  assert.deepEqual(h.checkPinsCalls, ["ws-a", "ws-b"]);
  // getContextIdIfNeeded override prevented active Space default container stamp,
  // and zenDefaultUserContextId was cleared when targeting a different Space.
  assert.equal(restoredPin.hasAttribute("zenDefaultUserContextId"), false);
  assert.equal("zenDefaultUserContextId" in h.tabStates.get(restoredPin), false);

  // 2. Mixed pinned/unpinned split group must NOT call splitTabs (avoids Zen duplicateTab)
  await h.engine.restoreEntries(
    [
      {
        id: "m1",
        url: "https://m1.example",
        workspaceId: "ws-a",
        splitGroupId: "sg-mixed",
        splitGridType: "vsep",
        splitIndex: 0,
        state: { pinned: true, entries: [{ url: "https://m1.example" }], index: 1 },
      },
      {
        id: "m2",
        url: "https://m2.example",
        workspaceId: "ws-a",
        splitGroupId: "sg-mixed",
        splitGridType: "vsep",
        splitIndex: 1,
        state: { pinned: false, entries: [{ url: "https://m2.example" }], index: 1 },
      },
    ],
    { select: false, restoreSplitViews: true }
  );
  assert.equal(h.splitCalls.length, 0);

  // 3. Uniform unpinned split group DOES recreate split view
  await h.engine.restoreEntries(
    [
      {
        id: "u1",
        url: "https://u1.example",
        workspaceId: "ws-b",
        splitGroupId: "sg-ok",
        splitGridType: "hsep",
        splitIndex: 0,
        state: { pinned: false, entries: [{ url: "https://u1.example" }], index: 1 },
      },
      {
        id: "u2",
        url: "https://u2.example",
        workspaceId: "ws-b",
        splitGroupId: "sg-ok",
        splitGridType: "hsep",
        splitIndex: 1,
        state: { pinned: false, entries: [{ url: "https://u2.example" }], index: 1 },
      },
    ],
    { select: false, restoreSplitViews: true }
  );
  assert.equal(h.splitCalls.length, 1);
  assert.equal(h.splitCalls[0].gridType, "hsep");
  assert.equal(h.splitCalls[0].groupTabs.length, 2);
});
