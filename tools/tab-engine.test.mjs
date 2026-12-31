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
  const flushed = [];
  const engine = createTabEngine({
    window,
    document,
    store,
    onCleanup: fn => cleanups.push(fn),
    isTornDown: () => tornDown,
    Services,
    SessionStore,
    gBrowser,
    flusher: {
      async flush(browser) {
        flushed.push(browser);
      },
    },
  });

  return {
    engine,
    window,
    document,
    store,
    tabs,
    makeTab,
    tabStates,
    SessionStore,
    Services,
    removedTabs,
    addedEntries,
    splitCalls,
    checkPinsCalls,
    cleanups,
    flushed,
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

test("TabEngine respects synced lastAccessed/snooze, propagates actions, and isolates sync-only-pinned-tabs", async () => {
  const now = Date.now();
  const h = createTabEngineHarness();
  const propagated = [];
  let unpinnedSyncEnabled = true;

  h.store.isUnpinnedWindowSyncEnabled = () => unpinnedSyncEnabled;
  h.store.propagateSyncedTabState = (_win, updates) => propagated.push(updates);
  h.store.getSyncedTabState = () =>
    unpinnedSyncEnabled
      ? {
          protectedSyncIds: new Set(),
          lastAccessedBySyncId: new Map([["sync-recent-other", now - 30 * MS.m]]),
          snoozedUntilBySyncId: new Map([["sync-snoozed-other", now + 2 * MS.h]]),
        }
      : null;

  const recentOtherTab = h.makeTab({
    id: "sync-recent-other",
    url: "https://recent-other.example",
    lastAccessed: now - 20 * MS.h,
  });
  const snoozedOtherTab = h.makeTab({
    id: "sync-snoozed-other",
    url: "https://snoozed-other.example",
    lastAccessed: now - 20 * MS.h,
  });
  const dueTab = h.makeTab({
    id: "sync-due",
    url: "https://due.example",
    lastAccessed: now - 20 * MS.h,
  });
  h.tabs.push(recentOtherTab, snoozedOtherTab, dueTab);

  // Full sync: tabs active or snoozed in another synced window are spared, and countdown reflects synced timestamps
  const remainingRecent = h.engine.getTabAutoArchiveRemainingMs(recentOtherTab);
  assert.equal(remainingRecent > 11 * MS.h, true);
  const remainingSnoozed = h.engine.getTabAutoArchiveRemainingMs(snoozedOtherTab);
  assert.equal(remainingSnoozed > MS.h, true);

  const archived = await h.engine.scanAndArchive({
    getThresholdMs: () => 12 * MS.h,
    skipAudible: true,
    syncedTabState: h.store.getSyncedTabState(),
  });
  assert.deepEqual(
    archived.map(e => e.url),
    ["https://due.example"]
  );

  // Actions propagate to other synced windows, and applySyncedTabState updates local twin
  h.engine.setTabsExcluded([recentOtherTab], true, { showFeedback: false });
  h.engine.snoozeTabs([snoozedOtherTab], MS.h, { showFeedback: false });
  h.engine.touchTabActivity(recentOtherTab);
  assert.equal(propagated.length, 3);
  assert.equal(propagated[0][0].excluded, true);
  assert.equal(propagated[1][0].snoozedUntil > now, true);
  assert.equal(propagated[2][0].lastAccessed >= now, true);

  h.engine.applySyncedTabState([{ syncId: "sync-snoozed-other", excluded: true, clearPending: true }]);
  assert.equal(h.engine.isTabManuallyExcluded(snoozedOtherTab), true);

  // Sync-only-pinned-tabs: getSyncedTabStates & getProtectedSyncIds stop sharing unpinned tabs
  unpinnedSyncEnabled = false;
  assert.equal(h.engine.isUnpinnedSyncedWindow(), false);
  assert.equal(h.engine.getSyncedTabStates(), null);
  assert.deepEqual(h.engine.getProtectedSyncIds(), []);
  h.engine.applySyncedTabState([{ syncId: "sync-snoozed-other", excluded: false }]);
  assert.equal(h.engine.isTabManuallyExcluded(snoozedOtherTab), true);
});

test("TabEngine reads and archives from _zenContentsVisible owner tab and defers non-owner shells on auto-sweep", async () => {
  const now = Date.now();
  const hOwner = createTabEngineHarness();
  const hShell = createTabEngineHarness();

  // Wire a minimal shared store sync bridge between hOwner (Window 1) and hShell (Window 2)
  let syncOnlyPinned = false;
  const engines = [
    { win: hOwner.window, engine: hOwner.engine },
    { win: hShell.window, engine: hShell.engine },
  ];
  const findOwnerBridge = (forWin, syncId, { pinned = false } = {}) => {
    if (!pinned && syncOnlyPinned) {
      return null;
    }
    for (const item of engines) {
      if (item.win === forWin) {
        continue;
      }
      const owner = item.engine.findSyncedOwner(syncId);
      if (owner) {
        return owner;
      }
    }
    return null;
  };
  hOwner.store.findSyncedOwner = findOwnerBridge;
  hShell.store.findSyncedOwner = findOwnerBridge;

  // Window 1 owns live YouTube tab + live pinned tab + split pair (A, B)
  const ownerYt = hOwner.makeTab({
    id: "sync-yt",
    url: "https://youtube.com/watch?v=real",
    title: "Real Video",
    lastAccessed: now - 20 * MS.h,
  });
  ownerYt._zenContentsVisible = true;
  const ownerPinned = hOwner.makeTab({
    id: "sync-pin",
    url: "https://mail.example/inbox",
    title: "Inbox",
    pinned: true,
    lastAccessed: now - 20 * MS.h,
  });
  ownerPinned._zenContentsVisible = true;
  const ownerSplitA = hOwner.makeTab({
    id: "sync-sa",
    url: "https://split-a.example",
    lastAccessed: now - 20 * MS.h,
  });
  ownerSplitA._zenContentsVisible = true;
  const ownerSplitB = hOwner.makeTab({
    id: "sync-sb",
    url: "https://split-b.example",
    lastAccessed: now - 20 * MS.h,
  });
  ownerSplitB._zenContentsVisible = true;
  hOwner.tabs.push(ownerYt, ownerPinned, ownerSplitA, ownerSplitB);
  hOwner.window.gZenViewSplitter._data = [
    { groupId: 1, gridType: "vsep", tabs: [ownerSplitA, ownerSplitB] },
  ];

  // Window 2 holds empty shells (about:blank, no _zenContentsVisible) for the same synced IDs
  const shellYt = hShell.makeTab({
    id: "sync-yt",
    url: "about:blank",
    title: "Real Video",
    lastAccessed: now - 20 * MS.h,
  });
  const shellPinned = hShell.makeTab({
    id: "sync-pin",
    url: "about:blank",
    title: "Inbox",
    pinned: true,
    lastAccessed: now - 20 * MS.h,
  });
  const shellSplitA = hShell.makeTab({
    id: "sync-sa",
    url: "about:blank",
    lastAccessed: now - 20 * MS.h,
  });
  const shellSplitB = hShell.makeTab({
    id: "sync-sb",
    url: "about:blank",
    lastAccessed: now - 20 * MS.h,
  });
  const unloadedBoth = hShell.makeTab({
    id: "sync-unloaded",
    url: "https://unloaded.example",
    lastAccessed: now - 20 * MS.h,
  });
  hShell.tabs.push(shellYt, shellPinned, shellSplitA, shellSplitB, unloadedBoth);
  hShell.window.gZenViewSplitter._data = [
    { groupId: 1, gridType: "vsep", tabs: [shellSplitA, shellSplitB] },
  ];

  // 1. Shell window resolves real URL for exclusion & countdown, and Pending Review sees real URL
  assert.equal(hShell.engine.getTabUrlForExclusion(shellYt), "https://youtube.com/watch?v=real");
  assert.equal(hShell.engine.getTabUrlForExclusion(shellPinned), "https://mail.example/inbox");
  assert.equal(hShell.engine.getTabAutoArchiveRemainingMs(shellYt), 0);

  const ownerSnap = hOwner.engine.getSyncedTabStates({ skipAudible: true });
  assert.equal(ownerSnap.ownedSyncIds.includes("sync-yt"), true);
  assert.equal(
    new Map(ownerSnap.ownerUrlBySyncId).get("sync-yt"),
    "https://youtube.com/watch?v=real"
  );

  const syncedStateForShell = {
    protectedSyncIds: new Set(ownerSnap.protectedSyncIds),
    lastAccessedBySyncId: new Map(ownerSnap.lastAccessedBySyncId),
    snoozedUntilBySyncId: new Map(ownerSnap.snoozedUntilBySyncId),
    ownedByOtherSyncIds: new Set(ownerSnap.ownedSyncIds),
    ownerUrlBySyncId: new Map(ownerSnap.ownerUrlBySyncId),
  };

  // Pending Review (askBeforeArchive: true) in Window 2 still shows the real owner URLs
  hShell.store.shouldAskBeforeArchive = () => true;
  await hShell.engine.scanAndArchive({
    getThresholdMs: () => 12 * MS.h,
    skipAudible: true,
    syncedTabState: syncedStateForShell,
    askBeforeArchive: true,
    showToast: false,
  });
  assert.equal(
    hShell.engine.getPendingDescriptors().find(d => d.tab === shellYt)?.url,
    "https://youtube.com/watch?v=real"
  );
  hShell.store.shouldAskBeforeArchive = () => false;

  // 2. Auto-archive (askBeforeArchive: false) in Window 2 defers owner-held tabs & split group
  //    to Window 1, while still archiving tabs not owned by any other window (unloadedBoth).
  const autoArchivedByShell = await hShell.engine.scanAndArchive({
    getThresholdMs: () => 12 * MS.h,
    skipAudible: true,
    syncedTabState: syncedStateForShell,
    askBeforeArchive: false,
    showToast: false,
  });
  assert.deepEqual(
    autoArchivedByShell.map(e => e.url),
    ["https://unloaded.example"]
  );

  // 3. Manual archive from Window 2 on a shell tab serializes & flushes Window 1's real owner tab
  const manuallyArchived = await hShell.engine.archiveTabs([shellYt], {
    reason: "manual",
    showToast: false,
  });
  assert.equal(manuallyArchived.length, 1);
  assert.equal(manuallyArchived[0].url, "https://youtube.com/watch?v=real");
  assert.equal(hOwner.flushed.includes(ownerYt.linkedBrowser), true);

  // 4. Even in sync-only-pinned-tabs mode, manual archive on a pinned shell still reads Window 1's owner
  syncOnlyPinned = true;
  const manuallyArchivedPinned = await hShell.engine.archiveTabs([shellPinned], {
    reason: "manual",
    showToast: false,
  });
  assert.equal(manuallyArchivedPinned.length, 1);
  assert.equal(manuallyArchivedPinned[0].url, "https://mail.example/inbox");
  assert.equal(hOwner.flushed.includes(ownerPinned.linkedBrowser), true);

  // 5. archiveAllUnpinnedInSpace respects protectedSyncIds from another synced window
  syncOnlyPinned = false;
  hShell.store.getSyncedTabState = () => ({
    protectedSyncIds: new Set(["sync-sa", "sync-sb"]),
    lastAccessedBySyncId: new Map(),
    snoozedUntilBySyncId: new Map(),
    ownedByOtherSyncIds: new Set(),
    ownerUrlBySyncId: new Map(),
  });
  const archivedAll = await hShell.engine.archiveAllUnpinnedInSpace("ws-a");
  assert.equal(archivedAll.length, 0);

  // 6. Manual archive of a shell tab runs beforeunload on the owning window and aborts cleanly on cancel
  const ownerGuardTab = hOwner.makeTab({
    id: "sync-guard",
    url: "https://editor.example/draft",
    title: "Draft",
    lastAccessed: now - 20 * MS.h,
  });
  ownerGuardTab._zenContentsVisible = true;
  const shellGuardTab = hShell.makeTab({
    id: "sync-guard",
    url: "about:blank",
    title: "Draft",
    lastAccessed: now - 20 * MS.h,
  });
  hOwner.tabs.push(ownerGuardTab);
  hShell.tabs.push(shellGuardTab);
  const ownerBeforeUnloadCalls = [];
  const origOwnerBeforeUnload = hOwner.window.gBrowser.runBeforeUnloadForTabs;
  hOwner.window.gBrowser.runBeforeUnloadForTabs = async list => {
    ownerBeforeUnloadCalls.push(list);
    return true; // user clicked Stay on page
  };
  const aborted = await hShell.engine.archiveTabs([shellGuardTab], {
    reason: "manual",
    showToast: false,
  });
  assert.equal(aborted.length, 0);
  assert.deepEqual(ownerBeforeUnloadCalls, [[ownerGuardTab]]);
  assert.equal(hOwner.tabs.includes(ownerGuardTab), true);
  assert.equal(hShell.tabs.includes(shellGuardTab), true);
  hOwner.window.gBrowser.runBeforeUnloadForTabs = origOwnerBeforeUnload;

  // 7. If ownership swaps to the local tab during await flush(), archiveReservedTabs serializes the live local tab
  const ownerSwapTab = hOwner.makeTab({
    id: "sync-swap",
    url: "https://stale-owner.example",
    title: "Swap",
    lastAccessed: now - 20 * MS.h,
  });
  ownerSwapTab._zenContentsVisible = true;
  const shellSwapTab = hShell.makeTab({
    id: "sync-swap",
    url: "https://swapped-local.example",
    title: "Swap",
    lastAccessed: now - 20 * MS.h,
  });
  hOwner.tabs.push(ownerSwapTab);
  hShell.tabs.push(shellSwapTab);
  const origFind = hOwner.engine.findSyncedOwner;
  hShell.store.findSyncedOwner = (forWin, syncId, opts) => {
    if (syncId === "sync-swap" && forWin === hShell.window) {
      const owner = origFind(syncId);
      return owner
        ? {
            ...owner,
            async flush() {
              // Simulate docshell swap into Window 2 while flush is awaiting
              delete ownerSwapTab._zenContentsVisible;
              shellSwapTab._zenContentsVisible = true;
            },
          }
        : null;
    }
    return findOwnerBridge(forWin, syncId, opts);
  };
  const swappedArchived = await hShell.engine.archiveTabs([shellSwapTab], {
    reason: "manual",
    showToast: false,
  });
  assert.equal(swappedArchived.length, 1);
  assert.equal(swappedArchived[0].url, "https://swapped-local.example");
  hShell.store.findSyncedOwner = findOwnerBridge;

  // 8. getSyncedTabStates protects undiscardable, zenModeActive, and selectedBrowsers;
  //    applySyncedTabState preserves longer local snooze on snoozedUntil: 0 with lastAccessed;
  //    toast() forwards the command event to button.command(event).
  const undiscardTab = hOwner.makeTab({ id: "sync-undisc", url: "https://undisc.example" });
  undiscardTab.undiscardable = true;
  const glanceTab = hOwner.makeTab({ id: "sync-glance", url: "https://glance.example" });
  glanceTab.linkedBrowser.zenModeActive = true;
  const splitPeerTab = hOwner.makeTab({ id: "sync-split-vis", url: "https://split-vis.example" });
  hOwner.tabs.push(undiscardTab, glanceTab, splitPeerTab);
  hOwner.window.gBrowser.selectedBrowsers = [splitPeerTab.linkedBrowser];
  hOwner.window.gBrowser.getTabForBrowser = b =>
    b === splitPeerTab.linkedBrowser ? splitPeerTab : null;
  const protectedSnap = hOwner.engine.getSyncedTabStates({ skipAudible: true });
  assert.equal(protectedSnap.protectedSyncIds.includes("sync-undisc"), true);
  assert.equal(protectedSnap.protectedSyncIds.includes("sync-glance"), true);
  assert.equal(protectedSnap.protectedSyncIds.includes("sync-split-vis"), true);

  // Longer local snooze (> lastAccessed + 12h) must survive synced touch { snoozedUntil: 0, lastAccessed }
  const longSnoozeTab = hShell.makeTab({ id: "sync-long-snooze", url: "https://long.example" });
  hShell.tabs.push(longSnoozeTab);
  hShell.engine.snoozeTabs([longSnoozeTab], 48 * MS.h, { showFeedback: false });
  hShell.engine.applySyncedTabState([
    { syncId: "sync-long-snooze", lastAccessed: now, snoozedUntil: 0 },
  ]);
  assert.equal(hShell.engine.getTabAutoArchiveRemainingMs(longSnoozeTab) > 36 * MS.h, true);

  // toast() forwards event to button.command(event)
  let receivedEvent = null;
  let capturedCmd = null;
  hShell.window.gZenUIManager.showToast = async (_id, opts) => {
    capturedCmd = opts.button.command;
  };
  await hShell.engine.toast("zen-tab-archive-toast-pending", {
    button: {
      id: "btn-review",
      labelId: "zen-tab-archive-toast-review",
      command: ev => {
        receivedEvent = ev;
      },
    },
  });
  const fakeEvent = { currentTarget: { disabled: false, isConnected: false } };
  await capturedCmd(fakeEvent);
  assert.equal(receivedEvent, fakeEvent);

  // 9. Mixed multi-window close closes remote owner + local shell with closeWindowWithLastTab:false
  //    and yields a macrotask before closing local-owned tabs so ZenWindowSync does not drop TabClose.
  const ownerBatchTab = hOwner.makeTab({
    id: "sync-batch-remote",
    url: "https://batch-remote.example",
    lastAccessed: now - 20 * MS.h,
  });
  ownerBatchTab._zenContentsVisible = true;
  const shellBatchTab = hShell.makeTab({
    id: "sync-batch-remote",
    url: "about:blank",
    lastAccessed: now - 20 * MS.h,
  });
  const localOwnedBatchTab = hShell.makeTab({
    id: "sync-batch-local",
    url: "https://batch-local.example",
    lastAccessed: now - 20 * MS.h,
  });
  localOwnedBatchTab._zenContentsVisible = true;
  hOwner.tabs.push(ownerBatchTab);
  hShell.tabs.push(shellBatchTab, localOwnedBatchTab);

  const closeEvents = [];
  const origOwnerRemove = hOwner.window.gBrowser.removeTabs;
  const origShellRemove = hShell.window.gBrowser.removeTabs;
  let syncLockActive = false;
  hOwner.window.gBrowser.removeTabs = (list, opts) => {
    closeEvents.push({ win: "owner", ids: list.map(t => t.id), closeWindowWithLastTab: opts?.closeWindowWithLastTab });
    syncLockActive = true;
    queueMicrotask(() => {
      syncLockActive = false;
    });
    return origOwnerRemove(list, opts);
  };
  hShell.window.gBrowser.removeTabs = (list, opts) => {
    closeEvents.push({
      win: "shell",
      ids: list.map(t => t.id),
      closeWindowWithLastTab: opts?.closeWindowWithLastTab,
      lockActive: syncLockActive,
    });
    return origShellRemove(list, opts);
  };

  const mixedArchived = await hShell.engine.archiveTabs([shellBatchTab, localOwnedBatchTab], {
    reason: "manual",
    showToast: false,
  });
  assert.equal(mixedArchived.length, 2);
  assert.deepEqual(closeEvents, [
    { win: "owner", ids: ["sync-batch-remote"], closeWindowWithLastTab: false },
    { win: "shell", ids: ["sync-batch-remote"], closeWindowWithLastTab: false, lockActive: true },
    { win: "shell", ids: ["sync-batch-local"], closeWindowWithLastTab: false, lockActive: false },
  ]);
  hOwner.window.gBrowser.removeTabs = origOwnerRemove;
  hShell.window.gBrowser.removeTabs = origShellRemove;
});

test("TabEngine persists pending unseen dot across sessions and synced windows", async () => {
  const now = Date.now();
  const h1 = createTabEngineHarness();
  const h2 = createTabEngineHarness();
  h1.store.shouldAskBeforeArchive = () => true;
  h2.store.shouldAskBeforeArchive = () => true;

  // Wire minimal separator button DOM in both windows to inspect `has-unseen`.
  const wirePendingButtons = harness => {
    const sections = new Map();
    for (const wsId of ["ws-a", "ws-b"]) {
      const btnAttrs = new Map();
      const btn = {
        hidden: true,
        dataset: {},
        isConnected: true,
        getAttribute: k => (btnAttrs.has(k) ? btnAttrs.get(k) : null),
        setAttribute: (k, v) => btnAttrs.set(k, String(v)),
        hasAttribute: k => btnAttrs.has(k),
        removeAttribute: k => btnAttrs.delete(k),
        querySelector: () => null,
      };
      const secAttrs = new Map([["zen-workspace-id", wsId]]);
      const section = {
        getAttribute: k => (secAttrs.has(k) ? secAttrs.get(k) : null),
        setAttribute: (k, v) => secAttrs.set(k, String(v)),
        hasAttribute: k => secAttrs.has(k),
        removeAttribute: k => secAttrs.delete(k),
        querySelector: sel =>
          sel === ".pinned-tabs-container-separator"
            ? { querySelector: () => btn }
            : sel === ".zen-tab-archive-pending-button"
              ? btn
              : null,
        _btn: btn,
      };
      sections.set(wsId, section);
    }
    harness.document.querySelectorAll = sel =>
      sel.includes("zen-workspace-pinned-tabs-section") ? [...sections.values()] : [];
    return sections;
  };

  const sec1 = wirePendingButtons(h1);
  const sec2 = wirePendingButtons(h2);

  // Wire synced state propagation between h1 and h2.
  const syncedUpdates = [];
  h1.store.propagateSyncedTabState = (_win, updates) => {
    syncedUpdates.push(...updates);
    h2.engine.applySyncedTabState(updates);
  };
  h2.store.getSyncedTabState = () => {
    const snap = h1.engine.getSyncedTabStates();
    return {
      protectedSyncIds: new Set(snap.protectedSyncIds),
      lastAccessedBySyncId: new Map(snap.lastAccessedBySyncId),
      snoozedUntilBySyncId: new Map(snap.snoozedUntilBySyncId),
      keptAtBySyncId: new Map(snap.keptAtBySyncId),
      seenPendingBySyncId: new Map(snap.seenPendingBySyncId),
      ownedByOtherSyncIds: new Set(snap.ownedSyncIds),
      ownerUrlBySyncId: new Map(snap.ownerUrlBySyncId),
    };
  };

  const tabUnseen = h1.makeTab({
    id: "sync-unseen",
    url: "https://unseen.example",
    workspaceId: "ws-a",
    lastAccessed: now - 20 * MS.h,
  });
  const tabSeen = h1.makeTab({
    id: "sync-seen",
    url: "https://seen.example",
    workspaceId: "ws-b",
    lastAccessed: now - 20 * MS.h,
  });
  h1.tabs.push(tabUnseen, tabSeen);

  // Initial refresh without markAllSeen lights up dot on both spaces.
  h1.engine.refreshPendingBucket({ notifyNew: false });
  assert.equal(sec1.get("ws-a")._btn.getAttribute("has-unseen"), "true");
  assert.equal(sec1.get("ws-b")._btn.getAttribute("has-unseen"), "true");

  // Marking ws-b tab as seen persists effectiveLastAccessed to SessionStore and clears only ws-b dot.
  const expectedSeenAt = String(Math.round(now - 20 * MS.h));
  assert.equal(h1.engine.markPendingTabsSeen([tabSeen]), true);
  assert.equal(
    h1.SessionStore.getCustomTabValue(tabSeen, "zen-tab-archive-pending-seen"),
    expectedSeenAt
  );
  assert.equal(h1.SessionStore.getCustomTabValue(tabUnseen, "zen-tab-archive-pending-seen"), "");
  assert.equal(sec1.get("ws-a")._btn.getAttribute("has-unseen"), "true");
  assert.equal(sec1.get("ws-b")._btn.hasAttribute("has-unseen"), false);
  assert.equal(
    syncedUpdates.some(u => u.syncId === "sync-seen" && u.pendingSeenAt === Number(expectedSeenAt)),
    true
  );

  // Temporary non-activity suppression (e.g. 1s audio chime) must NOT clear persisted pending-seen.
  tabSeen.soundPlaying = true;
  h1.engine.refreshPendingBucket({ notifyNew: false });
  assert.equal(
    h1.SessionStore.getCustomTabValue(tabSeen, "zen-tab-archive-pending-seen"),
    expectedSeenAt
  );
  tabSeen.soundPlaying = false;
  h1.engine.refreshPendingBucket({ notifyNew: false });
  assert.equal(sec1.get("ws-b")._btn.hasAttribute("has-unseen"), false);

  // Newly opened synced window mirrors seenPendingBySyncId from h1 so ws-b stays off while ws-a stays on.
  const tabUnseenW2 = h2.makeTab({
    id: "sync-unseen",
    url: "https://unseen.example",
    workspaceId: "ws-a",
    lastAccessed: now - 20 * MS.h,
  });
  const tabSeenW2 = h2.makeTab({
    id: "sync-seen",
    url: "https://seen.example",
    workspaceId: "ws-b",
    lastAccessed: now - 20 * MS.h,
  });
  h2.tabs.push(tabUnseenW2, tabSeenW2);
  h2.engine.refreshPendingBucket({ notifyNew: false });
  assert.equal(sec2.get("ws-a")._btn.getAttribute("has-unseen"), "true");
  assert.equal(sec2.get("ws-b")._btn.hasAttribute("has-unseen"), false);
  assert.equal(
    h2.SessionStore.getCustomTabValue(tabSeenW2, "zen-tab-archive-pending-seen"),
    expectedSeenAt
  );

  // External SessionStore custom-value wipe (e.g. ZenSessionManager.#refreshRestoredTabsState)
  // is reflected immediately without stale WeakSet drift and can be re-persisted.
  h2.SessionStore.deleteCustomTabValue(tabSeenW2, "zen-tab-archive-pending-seen");
  assert.equal(h2.engine.isTabPendingSeen(tabSeenW2), false);
  assert.equal(h2.engine.markPendingTabsSeen([tabSeenW2]), true);
  assert.equal(
    h2.SessionStore.getCustomTabValue(tabSeenW2, "zen-tab-archive-pending-seen"),
    expectedSeenAt
  );

  // Teardown/window-closing events must NOT wipe persisted pending-seen state.
  h1.setTornDown(true);
  h1.engine.touchTabActivity(tabSeen);
  h1.engine.clearTabPendingTracking(tabSeen);
  assert.equal(
    h1.SessionStore.getCustomTabValue(tabSeen, "zen-tab-archive-pending-seen"),
    expectedSeenAt
  );

  // Simulate session restart: fresh TabEngine over the same tabs + SessionStore custom values.
  const hRestart = createTabEngineHarness();
  hRestart.store.shouldAskBeforeArchive = () => true;
  const secRestart = wirePendingButtons(hRestart);
  const restartUnseen = hRestart.makeTab({
    id: "sync-unseen",
    url: "https://unseen.example",
    workspaceId: "ws-a",
    lastAccessed: now - 20 * MS.h,
  });
  const restartSeen = hRestart.makeTab({
    id: "sync-seen",
    url: "https://seen.example",
    workspaceId: "ws-b",
    lastAccessed: now - 20 * MS.h,
  });
  // Stale seen timestamp from an older idle cycle (e.g. duplicated tab or pre-init TabSelect)
  // must NOT suppress the unseen dot for a newer lastAccessed cycle.
  const restartStaleSeen = hRestart.makeTab({
    id: "sync-stale",
    url: "https://stale.example",
    workspaceId: "ws-a",
    lastAccessed: now - 15 * MS.h,
  });
  hRestart.SessionStore.setCustomTabValue(restartSeen, "zen-tab-archive-pending-seen", expectedSeenAt);
  hRestart.SessionStore.setCustomTabValue(
    restartStaleSeen,
    "zen-tab-archive-pending-seen",
    String(Math.round(now - 30 * MS.h))
  );
  hRestart.tabs.push(restartUnseen, restartSeen, restartStaleSeen);
  hRestart.engine.refreshPendingBucket({ notifyNew: false });
  assert.equal(secRestart.get("ws-a")._btn.getAttribute("has-unseen"), "true");
  assert.equal(secRestart.get("ws-b")._btn.hasAttribute("has-unseen"), false);
  assert.equal(hRestart.engine.isTabPendingSeen(restartStaleSeen), false);

  // Increasing threshold so tab is no longer time-due clears persisted pending-seen.
  hRestart.store.getEffectiveThresholdMs = () => 48 * MS.h;
  hRestart.engine.refreshPendingBucket({ notifyNew: false });
  assert.equal(
    hRestart.SessionStore.getCustomTabValue(restartSeen, "zen-tab-archive-pending-seen"),
    ""
  );
  hRestart.store.getEffectiveThresholdMs = () => 12 * MS.h;
  hRestart.SessionStore.setCustomTabValue(restartSeen, "zen-tab-archive-pending-seen", expectedSeenAt);

  // User interaction clears persisted seen flag so future re-pending shows dot again.
  hRestart.engine.touchTabActivity(restartSeen);
  assert.equal(
    hRestart.SessionStore.getCustomTabValue(restartSeen, "zen-tab-archive-pending-seen"),
    ""
  );

  // Archiving and restoring strips zen-tab-archive-pending-seen from state.extData.
  const tabWithExt = hRestart.makeTab({
    id: "sync-ext",
    url: "https://ext.example",
    workspaceId: "ws-a",
    lastAccessed: now - 20 * MS.h,
    extraState: {
      extData: {
        "zen-tab-archive-pending-seen": "1",
        "other-ext": "keep",
      },
    },
  });
  hRestart.tabs.push(tabWithExt);
  const archived = await hRestart.engine.archiveTabs([tabWithExt], {
    reason: "manual",
    showToast: false,
  });
  assert.equal(archived.length, 1);
  assert.equal(archived[0].state.extData["zen-tab-archive-pending-seen"], undefined);
  assert.equal(archived[0].state.extData["other-ext"], "keep");

  // Also strip legacy extData flag on restore.
  const restored = await hRestart.engine.restoreEntries(
    [
      {
        id: "legacy-seen-entry",
        url: "https://legacy-seen.example",
        title: "Legacy Seen",
        workspaceId: "ws-a",
        state: {
          entries: [{ url: "https://legacy-seen.example", title: "Legacy Seen" }],
          index: 1,
          extData: { "zen-tab-archive-pending-seen": "1" },
        },
      },
    ],
    { select: false }
  );
  assert.equal(restored.length, 1);
  const restoredTab = hRestart.tabs.at(-1);
  assert.equal(hRestart.tabStates.get(restoredTab).extData, undefined);
});

test("TabEngine keepTabsOpen persists kept-at timestamp dynamically across threshold changes and restarts", async () => {
  const now = Date.now();
  let currentThreshold = 24 * MS.h;
  const h1 = createTabEngineHarness();
  const h2 = createTabEngineHarness();
  h1.store.getThresholdMs = () => currentThreshold;
  h1.store.getEffectiveThresholdMs = () => currentThreshold;
  h2.store.getThresholdMs = () => currentThreshold;
  h2.store.getEffectiveThresholdMs = () => currentThreshold;
  h1.store.propagateSyncedTabState = (_win, updates) => h2.engine.applySyncedTabState(updates);

  const oldLastAccessed = now - 48 * MS.h;
  const t1 = h1.makeTab({
    id: "sync-keep",
    url: "https://keep.example",
    lastAccessed: oldLastAccessed,
  });
  const t2 = h2.makeTab({
    id: "sync-keep",
    url: "https://keep.example",
    lastAccessed: oldLastAccessed,
  });
  h1.tabs.push(t1);
  h2.tabs.push(t2);

  // 1. Keep Open records kept-at (not snooze-until), does not mutate tab.lastAccessed, and syncs to h2.
  assert.equal(h1.engine.keepTabsOpen([t1]), 1);
  const keptAt = Number(h1.SessionStore.getCustomTabValue(t1, "zen-tab-archive-kept-at"));
  assert.ok(Number.isFinite(keptAt) && keptAt >= now);
  assert.equal(h1.SessionStore.getCustomTabValue(t1, "zen-tab-archive-snooze-until"), "");
  assert.equal(t1.lastAccessed, oldLastAccessed);
  assert.equal(
    Number(h2.SessionStore.getCustomTabValue(t2, "zen-tab-archive-kept-at")),
    keptAt
  );

  // 2. Shrinking threshold (24h -> 1h) dynamically updates remaining time to ~1h instead of staying locked at 24h.
  currentThreshold = 1 * MS.h;
  const remainingAfterShrink = h1.engine.getTabAutoArchiveRemainingMs(t1);
  assert.ok(remainingAfterShrink > 0 && remainingAfterShrink <= 1 * MS.h);

  // 3. Simulating restart with keptAt persisted 2h ago and threshold lengthened to 24h keeps tab safe for ~22h.
  const hRestart = createTabEngineHarness();
  let restartThreshold = 24 * MS.h;
  hRestart.store.getThresholdMs = () => restartThreshold;
  hRestart.store.getEffectiveThresholdMs = () => restartThreshold;
  const tRestart = hRestart.makeTab({
    id: "sync-keep",
    url: "https://keep.example",
    lastAccessed: now - 72 * MS.h,
  });
  hRestart.SessionStore.setCustomTabValue(tRestart, "zen-tab-archive-kept-at", String(now - 2 * MS.h));
  hRestart.tabs.push(tRestart);
  const remainingAfterRestart = hRestart.engine.getTabAutoArchiveRemainingMs(tRestart);
  assert.ok(remainingAfterRestart > 21 * MS.h && remainingAfterRestart <= 22 * MS.h + 5000);

  // And if threshold shrinks to 1h after restart, the tab kept 2h ago is immediately due.
  restartThreshold = 1 * MS.h;
  assert.equal(hRestart.engine.getTabAutoArchiveRemainingMs(tRestart), 0);

  // 4. Explicit Delay (snoozeTabs) stays fixed at 3d even when threshold shrinks to 1h,
  //    and keepTabsOpen preserves a longer explicit Delay while clearing a shorter one.
  const tDelay = h1.makeTab({
    id: "sync-delay",
    url: "https://delay.example",
    lastAccessed: oldLastAccessed,
  });
  h1.tabs.push(tDelay);
  assert.equal(h1.engine.snoozeTabs([tDelay], 3 * MS.d), 1);
  currentThreshold = 1 * MS.h;
  assert.equal(h1.engine.keepTabsOpen([tDelay]), 1);
  assert.ok(Number(h1.SessionStore.getCustomTabValue(tDelay, "zen-tab-archive-snooze-until")) > now + 2 * MS.d);

  const tShortSnooze = h1.makeTab({
    id: "sync-short-snooze",
    url: "https://short-snooze.example",
    lastAccessed: oldLastAccessed,
  });
  h1.tabs.push(tShortSnooze);
  currentThreshold = 12 * MS.h;
  assert.equal(h1.engine.snoozeTabs([tShortSnooze], 1 * MS.h), 1);
  assert.equal(h1.engine.keepTabsOpen([tShortSnooze]), 1);
  assert.equal(h1.SessionStore.getCustomTabValue(tShortSnooze, "zen-tab-archive-snooze-until"), "");

  // 5. Late-registered synced window mirrors keptAtBySyncId into its own SessionStore,
  //    and touchTabActivity clears kept-at on peers even when local window lacked kept-at.
  const hLate = createTabEngineHarness();
  hLate.store.shouldAskBeforeArchive = () => true;
  hLate.store.getSyncedTabState = () => {
    const snap = h1.engine.getSyncedTabStates();
    return {
      protectedSyncIds: new Set(snap.protectedSyncIds),
      lastAccessedBySyncId: new Map(snap.lastAccessedBySyncId),
      snoozedUntilBySyncId: new Map(snap.snoozedUntilBySyncId),
      keptAtBySyncId: new Map(snap.keptAtBySyncId),
      seenPendingBySyncId: new Map(snap.seenPendingBySyncId),
      ownedByOtherSyncIds: new Set(snap.ownedSyncIds),
      ownerUrlBySyncId: new Map(snap.ownerUrlBySyncId),
    };
  };
  const tLate = hLate.makeTab({
    id: "sync-keep",
    url: "https://keep.example",
    lastAccessed: oldLastAccessed,
  });
  hLate.tabs.push(tLate);
  hLate.engine.refreshPendingBucket({ notifyNew: false });
  assert.equal(Number(hLate.SessionStore.getCustomTabValue(tLate, "zen-tab-archive-kept-at")), keptAt);

  // Clear local kept-at on h1 without touching h2, then touchTabActivity on h1 must still clear h2.
  h1.SessionStore.deleteCustomTabValue(t1, "zen-tab-archive-kept-at");
  h1.engine.touchTabActivity(t1);
  assert.equal(h1.SessionStore.getCustomTabValue(t1, "zen-tab-archive-kept-at"), "");
  assert.equal(h2.SessionStore.getCustomTabValue(t2, "zen-tab-archive-kept-at"), "");

  // 6. Archiving and restoring strips zen-tab-archive-kept-at from state.extData.
  const tExt = hRestart.makeTab({
    id: "sync-kept-ext",
    url: "https://kept-ext.example",
    lastAccessed: oldLastAccessed,
    extraState: {
      extData: {
        "zen-tab-archive-kept-at": String(now),
        "other-ext": "keep",
      },
    },
  });
  hRestart.tabs.push(tExt);
  const archived = await hRestart.engine.archiveTabs([tExt], {
    reason: "manual",
    showToast: false,
  });
  assert.equal(archived.length, 1);
  assert.equal(archived[0].state.extData["zen-tab-archive-kept-at"], undefined);
  assert.equal(archived[0].state.extData["other-ext"], "keep");

  const restoredKept = await hRestart.engine.restoreEntries(
    [
      {
        id: "legacy-kept-entry",
        url: "https://legacy-kept.example",
        title: "Legacy Kept",
        workspaceId: "ws-a",
        state: {
          entries: [{ url: "https://legacy-kept.example", title: "Legacy Kept" }],
          index: 1,
          extData: { "zen-tab-archive-kept-at": String(now) },
        },
      },
    ],
    { select: false }
  );
  assert.equal(restoredKept.length, 1);
  assert.equal(hRestart.tabStates.get(hRestart.tabs.at(-1)).extData, undefined);
});
