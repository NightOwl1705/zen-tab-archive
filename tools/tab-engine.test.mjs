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
