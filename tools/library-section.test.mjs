import assert from "node:assert/strict";
import test from "node:test";

import { MS } from "../src/resources/zen-tab-archive/ArchiveLogic.mjs";
import { createLibraryController } from "../src/resources/zen-tab-archive/LibrarySection.mjs";

const html = (strings, ...values) => ({ strings, values });
const repeat = (items, _keyFn, templateFn) => [...items].map(templateFn);

function findTemplates(node, predicate, out = []) {
  if (!node) {
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      findTemplates(item, predicate, out);
    }
    return out;
  }
  if (typeof node === "object" && Array.isArray(node.strings)) {
    if (predicate(node)) {
      out.push(node);
    }
    for (const val of node.values) {
      findTemplates(val, predicate, out);
    }
  }
  return out;
}

function createLibraryHarness({
  initialPrefs = {},
  spaces = [
    { uuid: "ws-a", name: "Work", icon: "💼" },
    { uuid: "ws-b", name: "Personal", icon: "" },
  ],
  entries = [],
  confirmResult = 0,
  zenLibraryDefinedAtStart = true,
} = {}) {
  const prefs = new Map([
    ["zen.library.last-tab", "history"],
    ["zen.library.hidden-tabs", ""],
    ["zen.tab-archive.library-active", false],
    ...Object.entries(initialPrefs),
  ]);
  const prefObservers = new Map();
  const cleanups = [];
  const toasts = [];
  const restoredCalls = [];
  const removedCalls = [];
  const addedCalls = [];
  const confirmCalls = [];
  let clearCalls = 0;
  let tornDown = false;
  let pendingSpaceFilter = null;
  let activeSpaces = [...spaces];

  const notifyPref = key => {
    for (const [branch, obsSet] of prefObservers) {
      if (key.startsWith(branch)) {
        for (const obs of [...obsSet]) {
          obs.observe(null, "nsPref:changed", key);
        }
      }
    }
  };

  const Services = {
    prefs: {
      getStringPref: (k, fb = "") => (prefs.has(k) ? String(prefs.get(k)) : fb),
      setStringPref(k, v) {
        prefs.set(k, String(v));
        notifyPref(k);
      },
      getBoolPref: (k, fb = false) => (prefs.has(k) ? Boolean(prefs.get(k)) : fb),
      setBoolPref(k, v) {
        prefs.set(k, Boolean(v));
        notifyPref(k);
      },
      clearUserPref(k) {
        prefs.delete(k);
        notifyPref(k);
      },
      addObserver(branch, obs) {
        if (!prefObservers.has(branch)) {
          prefObservers.set(branch, new Set());
        }
        prefObservers.get(branch).add(obs);
      },
      removeObserver(branch, obs) {
        prefObservers.get(branch)?.delete(obs);
      },
    },
    obs: {
      addObserver() {},
      removeObserver() {},
    },
    prompt: {
      BUTTON_POS_0: 1,
      BUTTON_POS_1: 256,
      BUTTON_TITLE_IS_STRING: 127,
      BUTTON_TITLE_CANCEL: 1,
      STD_OK_CANCEL_BUTTONS: 513,
      confirmEx(_win, title, message, flags, accept) {
        confirmCalls.push({ title, message, flags, accept });
        return confirmResult;
      },
    },
  };

  let libraryEl = null;
  let mountedSectionEl = null;
  const definedElements = new Map();
  const whenDefinedWaiters = new Map();

  class MockZenLibrary {
    static isLibraryOpen = false;
    static isAvailable = true;
    static toggle() {}
    static close() {
      MockZenLibrary.isLibraryOpen = false;
    }
    static getInstance() {
      return libraryEl;
    }
  }

  function makeLibraryElement() {
    const sections = {
      "space-routing": class {},
      history: class {},
    };
    const storedLast = prefs.get("zen.library.last-tab") || "history";
    let activeTab = storedLast in sections ? storedLast : "history";
    const el = {
      isConnected: true,
      zenLibrarySections: sections,
      get activeTab() {
        return activeTab;
      },
      set activeTab(val) {
        if (activeTab === val) {
          return;
        }
        activeTab = val;
        Services.prefs.setStringPref("zen.library.last-tab", val);
      },
      updateCount: 0,
      updateComplete: Promise.resolve(),
      requestUpdate() {
        this.updateCount++;
      },
    };
    return el;
  }

  if (zenLibraryDefinedAtStart) {
    definedElements.set("zen-library", MockZenLibrary);
    libraryEl = makeLibraryElement();
  }

  const windowListeners = new Map();
  const timers = [];
  const window = {
    Services,
    setTimeout(fn, ms) {
      const id = timers.length + 1;
      timers.push({ id, fn, ms, cleared: false });
      return id;
    },
    clearTimeout(id) {
      const t = timers.find(item => item.id === id);
      if (t) {
        t.cleared = true;
      }
    },
    requestAnimationFrame() {
      return 1;
    },
    cancelAnimationFrame() {},
    addEventListener(type, fn, opts) {
      const key = `${type}:${Boolean(opts?.capture)}`;
      if (!windowListeners.has(key)) {
        windowListeners.set(key, new Set());
      }
      windowListeners.get(key).add(fn);
    },
    removeEventListener(type, fn, opts) {
      const key = `${type}:${Boolean(opts?.capture)}`;
      windowListeners.get(key)?.delete(fn);
    },
    dispatchWindowEvent(type, event, { capture = true } = {}) {
      const key = `${type}:${capture}`;
      for (const fn of [...(windowListeners.get(key) ?? [])]) {
        fn(event);
      }
    },
    customElements: {
      get: name => definedElements.get(name),
      define(name, cls) {
        definedElements.set(name, cls);
        const resolvers = whenDefinedWaiters.get(name) ?? [];
        whenDefinedWaiters.delete(name);
        for (const resolve of resolvers) {
          resolve(cls);
        }
      },
      whenDefined(name) {
        if (definedElements.has(name)) {
          return Promise.resolve(definedElements.get(name));
        }
        return new Promise(resolve => {
          if (!whenDefinedWaiters.has(name)) {
            whenDefinedWaiters.set(name, []);
          }
          whenDefinedWaiters.get(name).push(resolve);
        });
      },
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };

  const document = {
    documentElement: {},
    l10n: {
      formatValues: async items =>
        items.map(item => (typeof item === "string" ? item : item.id)),
    },
    querySelector: sel => {
      if (sel === "zen-library") {
        return libraryEl;
      }
      if (sel === "zen-tab-archive-library-section") {
        return mountedSectionEl;
      }
      return null;
    },
    getElementById: () => null,
  };

  const store = {
    prefBranch: "zen.tab-archive.",
    entries: [...entries],
    shouldRemoveOnRestore: () => true,
    shouldSelectOnRestore: () => true,
    async runAutoArchiveSweep() {
      return 0;
    },
    async restore(ids, opts) {
      restoredCalls.push({ ids, opts });
      return store.entries.filter(e => ids.includes(e.id));
    },
    async remove(ids) {
      removedCalls.push(ids);
      const set = new Set(ids);
      const removed = store.entries.filter(e => set.has(e.id));
      store.entries = store.entries.filter(e => !set.has(e.id));
      return removed;
    },
    async clear() {
      clearCalls++;
      const removed = [...store.entries];
      store.entries = [];
      return removed;
    },
    async add(list) {
      addedCalls.push(list);
      store.entries.unshift(...list);
    },
  };

  const engine = {
    zenIcons: "chrome://browser/skin/zen-icons/",
    spaces: () => activeSpaces,
    getActiveWorkspaceId: () => activeSpaces[0]?.uuid || "",
    getPendingSpaceFilter: () => pendingSpaceFilter,
    setPendingSpaceFilter: ws => {
      pendingSpaceFilter = ws;
    },
    startOfDay: ts => {
      const d = new Date(ts);
      d.setHours(0, 0, 0, 0);
      return d;
    },
    archivedDayTitle: ts => new Date(ts).toISOString().slice(0, 10),
    relativeAgeText: () => "1h ago",
    hostOf: url => new URL(url).hostname,
    fmt: { time: { format: () => "10:00" } },
    toast: (id, opts) => toasts.push({ id, opts }),
    saveFailed: () => toasts.push({ id: "save-failed" }),
  };

  class MockZenLibrarySearchSection {
    constructor() {
      this.activeFilters = new Set();
      this.searchQuery = "";
      this.activeWhenDays = 0;
      this.updateCount = 0;
      this._attrs = new Set(["showing"]);
    }
    isFilterActive(group, id) {
      return this.activeFilters.has(`${group}:${id}`);
    }
    hasAttribute(name) {
      return this._attrs.has(name);
    }
    querySelector() {
      return null;
    }
    requestUpdate() {
      this.updateCount++;
    }
  }

  const controller = createLibraryController({
    window,
    document,
    store,
    engine,
    Services,
    onCleanup: (fn, opts) => cleanups.push({ fn, opts }),
    isTornDown: () => tornDown,
    loadZenLibrary: async () => MockZenLibrary,
    loadLibraryModules: async () => ({
      html,
      repeat,
      ZenLibrarySearchSection: MockZenLibrarySearchSection,
      PAGE_SIZE: 100,
      MS_PER_DAY: MS.d,
      whenFilterGroup: id => ({ id: "when", titleL10nId: id }),
    }),
  });

  return {
    controller,
    window,
    document,
    store,
    engine,
    prefs,
    Services,
    cleanups,
    toasts,
    restoredCalls,
    removedCalls,
    addedCalls,
    confirmCalls,
    timers,
    MockZenLibrary,
    getLibraryEl: () => libraryEl,
    triggerLazyDefineZenLibrary() {
      libraryEl = makeLibraryElement();
      // Simulate upstream ZenLibrary.constructor() overwriting last-tab to "history"
      // because "archived" is not in initial zenLibrarySections.
      Services.prefs.setStringPref("zen.library.last-tab", "history");
      window.customElements.define("zen-library", MockZenLibrary);
    },
    setSpaces(next) {
      activeSpaces = [...next];
    },
    setMountedSection(el) {
      mountedSectionEl = el;
    },
    getClearCalls: () => clearCalls,
    setConfirmResult: val => {
      confirmResult = val;
    },
    teardown(windowClosing = false) {
      tornDown = true;
      for (const { fn, opts } of [...cleanups].reverse()) {
        if (!windowClosing || opts?.onWindowClose) {
          fn();
        }
      }
    },
  };
}

test("LibrarySection restores Archived Tabs on restart, ignores foreign window constructor writes, and respects Ctrl+H", async () => {
  // 1. Restart with library-active=true & ZenLibrary constructor having overwritten last-tab to "history"
  const h = createLibraryHarness({
    initialPrefs: {
      "zen.library.last-tab": "history",
      "zen.tab-archive.library-active": true,
    },
  });
  await h.controller.setup();
  assert.equal(h.getLibraryEl().activeTab, "archived");
  assert.equal(h.prefs.get("zen.library.last-tab"), "archived");
  assert.equal(h.prefs.get("zen.tab-archive.library-active"), true);

  // 2. Foreign newly-opened window / private window constructor writes last-tab="history"
  //    without changing this window's library.activeTab -> library-active MUST stay true!
  h.Services.prefs.setStringPref("zen.library.last-tab", "history");
  assert.equal(h.prefs.get("zen.tab-archive.library-active"), true);

  // 3. Switching THIS window's Library away from "archived" clears library-active immediately
  h.getLibraryEl().activeTab = "history";
  assert.equal(h.prefs.get("zen.tab-archive.library-active"), undefined);

  // Window close cleanup removes global pref observer
  h.teardown(true);
  h.Services.prefs.setStringPref("zen.library.last-tab", "archived");
  assert.equal(h.prefs.get("zen.tab-archive.library-active"), undefined);

  // 4. Lazy-loaded ZenLibrary opened via explicit Ctrl+H (key_gotoHistory) must NOT hijack to Archived Tabs
  const hLazy = createLibraryHarness({
    zenLibraryDefinedAtStart: false,
    initialPrefs: {
      "zen.library.last-tab": "archived",
      "zen.tab-archive.library-active": true,
    },
  });
  const setupPromise = hLazy.controller.setup();
  hLazy.window.dispatchWindowEvent("command", { target: { id: "key_gotoHistory" } }, { capture: true });
  assert.equal(hLazy.prefs.get("zen.tab-archive.library-active"), undefined);
  hLazy.triggerLazyDefineZenLibrary();
  await setupPromise;
  assert.equal(hLazy.getLibraryEl().activeTab, "history");
});

test("LibrarySection filters by space/when/reason, prunes stale spaces, requires 2-step bulk restore >= 15, and supports Clear + Undo", async () => {
  const now = Date.now();
  const entries = [];
  for (let i = 0; i < 16; i++) {
    entries.push({
      id: `today-${i}`,
      title: `Work Item ${i}`,
      url: `https://work.example/${i}`,
      workspaceId: "ws-a",
      reason: i % 2 === 0 ? "auto" : "manual",
      archivedAt: now - i * 1000,
    });
  }
  entries.push({
    id: "old-personal",
    title: "Personal Old",
    url: "https://personal.example/old",
    workspaceId: "ws-b",
    reason: "manual",
    archivedAt: now - 10 * MS.d,
  });

  const h = createLibraryHarness({ entries });
  await h.controller.setup();
  const SectionClass = h.window.customElements.get("zen-tab-archive-library-section");
  assert.ok(SectionClass);
  const section = new SectionClass();
  h.setMountedSection(section);

  // Filter by space, reason, and when
  section.filterBySpace("ws-a");
  assert.equal(section.getVisibleEntries().length, 16);

  section.activeFilters.add("reason:manual");
  assert.equal(section.getVisibleEntries().length, 8);

  section.activeFilters.clear();
  section.activeWhenDays = 1;
  assert.equal(section.getVisibleEntries().length, 16);

  // Stale space filter is pruned automatically if that Space is deleted
  section.activeWhenDays = 0;
  section.filterBySpace("ws-b");
  assert.equal(section.getVisibleEntries().length, 1);
  h.setSpaces([{ uuid: "ws-a", name: "Work", icon: "💼" }]);
  assert.equal(section.hasActiveFilters(), false);
  assert.equal(section.getVisibleEntries().length, 17);

  // 2-step confirmation for bulk group restore when group has >= 15 entries
  const firstRender = section.renderItems();
  const restoreBtns = findTemplates(firstRender, t =>
    t.strings.some(s => s.includes("zen-tab-archive-group-restore"))
  );
  assert.equal(restoreBtns.length, 1);
  const firstClick = restoreBtns[0].values.find(v => typeof v === "function");
  await firstClick();
  assert.equal(h.restoredCalls.length, 0);
  assert.ok(section._confirmGroupKey);

  // Second click confirms and triggers restore + toast
  const secondRender = section.renderItems();
  const confirmBtns = findTemplates(secondRender, t =>
    t.strings.some(s => s.includes("zen-tab-archive-group-restore"))
  );
  const secondClick = confirmBtns[0].values.find(v => typeof v === "function");
  await secondClick();
  assert.equal(h.restoredCalls.length, 1);
  assert.equal(h.restoredCalls[0].ids.length, 16);
  assert.equal(h.toasts.some(t => t.id === "zen-tab-archive-toast-restored"), true);

  // Clear All confirmation dialog (cancel -> no-op; accept -> clears + Undo toast restores all)
  h.setConfirmResult(1);
  const clearItem = () =>
    SectionClass.tabMenu.find(item => item.l10nId === "zen-tab-archive-library-clear-all");
  await clearItem().command();
  assert.equal(h.getClearCalls(), 0);
  assert.equal(h.store.entries.length, 17);

  h.setConfirmResult(0);
  await clearItem().command();
  assert.equal(h.getClearCalls(), 1);
  assert.equal(h.store.entries.length, 0);
  const clearedToast = h.toasts.find(t => t.id === "zen-tab-archive-toast-cleared");
  assert.ok(clearedToast?.opts?.button?.command);
  await clearedToast.opts.button.command();
  assert.equal(h.store.entries.length, 17);
});
