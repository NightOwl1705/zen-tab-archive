import assert from "node:assert/strict";
import test from "node:test";

import { createPendingReviewPanel } from "../src/resources/zen-tab-archive/PendingReviewPanel.mjs";

// Minimal DOM & XUL popup simulator for unit-testing PendingReviewPanel in Node.
function createMockDOM() {
  class MockClassList {
    #el;
    constructor(el) {
      this.#el = el;
    }
    #set() {
      const raw = this.#el.getAttribute("class") || "";
      return new Set(raw.split(/\s+/).filter(Boolean));
    }
    #save(set) {
      this.#el.setAttribute("class", [...set].join(" "));
    }
    add(...names) {
      const s = this.#set();
      names.forEach(n => s.add(n));
      this.#save(s);
    }
    remove(...names) {
      const s = this.#set();
      names.forEach(n => s.delete(n));
      this.#save(s);
    }
    contains(name) {
      return this.#set().has(name);
    }
    toggle(name, force) {
      const s = this.#set();
      const next = force === undefined ? !s.has(name) : Boolean(force);
      if (next) {
        s.add(name);
      } else {
        s.delete(name);
      }
      this.#save(s);
      return next;
    }
  }

  class MockElement {
    constructor(tagName, ownerDocument) {
      this.tagName = tagName;
      this.localName = tagName.toLowerCase();
      this.ownerDocument = ownerDocument;
      this.parentNode = null;
      this.children = [];
      this.attrs = new Map();
      this.listeners = new Map();
      this.classList = new MockClassList(this);
      this.hidden = false;
      this.disabled = false;
      this.checked = false;
      this.indeterminate = false;
      this.inert = false;
      this.textContent = "";
      this.state = "closed";
      this._rect = { width: 40, height: 20 };
      this._asyncHide = false;
      this.dataset = new Proxy(
        {},
        {
          get: (_t, prop) => {
            const attr = "data-" + String(prop).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);
            return this.attrs.get(attr);
          },
          set: (_t, prop, value) => {
            const attr = "data-" + String(prop).replace(/[A-Z]/g, m => `-${m.toLowerCase()}`);
            this.attrs.set(attr, String(value));
            return true;
          },
        }
      );
    }
    get id() {
      return this.attrs.get("id") || "";
    }
    set id(v) {
      this.attrs.set("id", String(v));
    }
    get isConnected() {
      let cur = this;
      while (cur) {
        if (cur === this.ownerDocument.documentElement) {
          return true;
        }
        cur = cur.parentNode;
      }
      return false;
    }
    setAttribute(name, value) {
      const str = String(value);
      this.attrs.set(name, str);
      if (name === "hidden") {
        this.hidden = true;
      } else if (name === "checked") {
        this.checked = str === "true" || str === "";
      }
    }
    getAttribute(name) {
      return this.attrs.has(name) ? this.attrs.get(name) : null;
    }
    hasAttribute(name) {
      return this.attrs.has(name);
    }
    removeAttribute(name) {
      this.attrs.delete(name);
      if (name === "hidden") {
        this.hidden = false;
      }
    }
    append(...nodes) {
      for (const node of nodes) {
        if (!node) {
          continue;
        }
        if (node.parentNode) {
          node.remove();
        }
        node.parentNode = this;
        this.children.push(node);
      }
    }
    appendChild(node) {
      this.append(node);
      return node;
    }
    replaceChildren(...nodes) {
      for (const child of this.children) {
        child.parentNode = null;
      }
      this.children = [];
      this.append(...nodes);
    }
    remove() {
      if (!this.parentNode) {
        return;
      }
      const idx = this.parentNode.children.indexOf(this);
      if (idx >= 0) {
        this.parentNode.children.splice(idx, 1);
      }
      this.parentNode = null;
    }
    contains(other) {
      let cur = other;
      while (cur) {
        if (cur === this) {
          return true;
        }
        cur = cur.parentNode;
      }
      return false;
    }
    addEventListener(type, fn) {
      if (!this.listeners.has(type)) {
        this.listeners.set(type, []);
      }
      this.listeners.get(type).push(fn);
    }
    removeEventListener(type, fn) {
      const list = this.listeners.get(type);
      if (!list) {
        return;
      }
      const idx = list.indexOf(fn);
      if (idx >= 0) {
        list.splice(idx, 1);
      }
    }
    dispatchEvent(event) {
      event.target ??= this;
      let stopped = false;
      event.stopPropagation ??= () => {
        stopped = true;
      };
      event.preventDefault ??= () => {
        event.defaultPrevented = true;
      };
      let cur = this;
      while (cur && !stopped) {
        event.currentTarget = cur;
        for (const fn of [...(cur.listeners.get(event.type) || [])]) {
          fn(event);
        }
        cur = event.bubbles === false ? null : cur.parentNode;
      }
      return !event.defaultPrevented;
    }
    focus() {
      this.ownerDocument.activeElement = this;
    }
    getBoundingClientRect() {
      return this._rect;
    }
    openPopup(anchor) {
      this._openedAnchor = anchor;
      this._openedScreenRect = null;
      this.state = "open";
    }
    openPopupAtScreenRect(position, x, y, width, height) {
      this._openedAnchor = null;
      this._openedScreenRect = { position, x, y, width, height };
      this.state = "open";
    }
    hidePopup() {
      if (this.state === "closed") {
        return;
      }
      if (this._asyncHide) {
        this.state = "hiding";
        queueMicrotask(() => {
          this.state = "closed";
          this.dispatchEvent({ type: "popuphidden", target: this, bubbles: false });
        });
        return;
      }
      this.state = "closed";
      this.dispatchEvent({ type: "popuphidden", target: this, bubbles: false });
    }
    matches(selector) {
      const chain = selector.trim().split(/\s+/);
      if (chain.length > 1) {
        if (!this.matches(chain[chain.length - 1])) {
          return false;
        }
        let ancestor = this.parentNode;
        for (let i = chain.length - 2; i >= 0; i--) {
          while (ancestor && !ancestor.matches(chain[i])) {
            ancestor = ancestor.parentNode;
          }
          if (!ancestor) {
            return false;
          }
          ancestor = ancestor.parentNode;
        }
        return true;
      }
      if (selector.startsWith("#")) {
        return this.id === selector.slice(1);
      }
      const parts = selector.match(/(?:^[a-z0-9-]+|\.[a-z0-9_-]+|\[[^\]]+\])/gi) || [];
      if (!parts.length) {
        return false;
      }
      for (const part of parts) {
        if (part.startsWith(".")) {
          if (!this.classList.contains(part.slice(1))) {
            return false;
          }
        } else if (part.startsWith("[")) {
          const m = /^\[([^=\]]+)(?:="([^"]*)")?\]$/.exec(part);
          if (!m) {
            return false;
          }
          const [, attr, expected] = m;
          if (expected === undefined) {
            if (!this.hasAttribute(attr)) {
              return false;
            }
          } else if (this.getAttribute(attr) !== expected) {
            return false;
          }
        } else if (this.localName !== part.toLowerCase()) {
          return false;
        }
      }
      return true;
    }
    closest(selector) {
      let cur = this;
      while (cur) {
        if (cur.matches(selector)) {
          return cur;
        }
        cur = cur.parentNode;
      }
      return null;
    }
    querySelectorAll(selector) {
      const results = [];
      const walk = node => {
        for (const child of node.children) {
          if (child.matches(selector)) {
            results.push(child);
          }
          walk(child);
        }
      };
      walk(this);
      return results;
    }
    querySelector(selector) {
      return this.querySelectorAll(selector)[0] || null;
    }
  }

  const document = {
    activeElement: null,
    l10n: {
      setAttributes(node, id, args) {
        node.setAttribute("data-l10n-id", id);
        if (args !== undefined) {
          node.setAttribute("data-l10n-args", JSON.stringify(args));
        }
      },
    },
    createElementNS(_ns, tag) {
      return new MockElement(tag, document);
    },
    getElementById(id) {
      return document.documentElement.querySelector(`#${id}`);
    },
    querySelector(sel) {
      return document.documentElement.querySelector(sel);
    },
    querySelectorAll(sel) {
      return document.documentElement.querySelectorAll(sel);
    },
  };
  document.documentElement = new MockElement("window", document);
  const popupSet = new MockElement("popupset", document);
  popupSet.id = "mainPopupSet";
  document.documentElement.append(popupSet);
  return { document, popupSet, MockElement };
}

function makeTab(id, label, url, workspaceId) {
  return {
    id,
    label,
    url,
    workspaceId,
    getAttribute: attr => (attr === "image" ? "" : null),
  };
}

function createHarness({ descriptors, spaces, activeWorkspaceId = "ws-a", archiveTabsImpl }) {
  const { document, MockElement } = createMockDOM();
  let pending = [...descriptors];
  const seen = new WeakSet();
  const selected = [];
  const kept = [];
  const archivedCalls = [];
  let syncButtonsCount = 0;

  const anchorA = new MockElement("button", document);
  anchorA.id = "anchor-a";
  const anchorB = new MockElement("button", document);
  anchorB.id = "anchor-b";
  document.documentElement.append(anchorA, anchorB);

  let controller;
  const engine = {
    getPendingDescriptors: () => pending,
    getSeenPendingTabs: () => seen,
    isTabPendingSeen: tab => seen.has(tab),
    markPendingTabsSeen: tabs => {
      let changed = false;
      for (const tab of tabs ?? []) {
        if (tab && !seen.has(tab)) {
          seen.add(tab);
          changed = true;
        }
      }
      if (changed) {
        syncButtonsCount++;
      }
      return changed;
    },
    syncPendingSeparatorButtons: () => {
      syncButtonsCount++;
    },
    refreshPendingBucket: () => {
      controller.refreshIfOpen();
    },
    spaces: () => spaces,
    getActiveWorkspaceId: () => activeWorkspaceId,
    selectTab: tab => selected.push(tab),
    keepTabsOpen: tabs => {
      kept.push(...tabs);
      const set = new Set(tabs);
      pending = pending.filter(d => !set.has(d.tab));
      controller.refreshIfOpen();
    },
    snoozeTabs: () => {},
    promptCustomDelay: () => {},
    archiveTabs: async tabs => {
      archivedCalls.push(tabs);
      if (archiveTabsImpl) {
        return archiveTabsImpl(tabs, () => {
          const set = new Set(tabs);
          pending = pending.filter(d => !set.has(d.tab));
        });
      }
      const set = new Set(tabs);
      pending = pending.filter(d => !set.has(d.tab));
      return tabs.map(t => ({ id: t.id }));
    },
    pinPendingTab: () => {},
    setTabsExcluded: () => {},
    getTabUrlForExclusion: tab => tab.url,
    toggleUrlExclusion: () => ({ changed: true, excluded: true }),
    toggleDomainExclusion: () => ({ changed: true, excluded: true, domain: "example.com" }),
    toast: () => {},
    hidePendingToast: () => {},
    readSortPref: () => "oldest",
    writeSortPref: () => {},
    hostOf: url => new URL(url).hostname,
    relativeAgeText: () => "12h ago",
  };
  const mockWindow = {};
  controller = createPendingReviewPanel({
    document,
    window: mockWindow,
    store: {
      getUrlExclusionState: url => ({ url, exact: false, matched: false }),
      getDomainExclusionState: () => ({ domain: "example.com", exact: false, matched: false }),
      toggleExcludedUrl: () => ({ changed: true, excluded: true }),
      toggleExcludedDomain: () => ({ changed: true, excluded: true, domain: "example.com" }),
    },
    engine,
  });

  return {
    document,
    window: mockWindow,
    controller,
    anchorA,
    anchorB,
    seen,
    selected,
    kept,
    archivedCalls,
    getSyncButtonsCount: () => syncButtonsCount,
    setPending: next => {
      pending = [...next];
    },
  };
}

test("PendingReviewPanel keydown guard protects child buttons while preserving row Enter/Space", () => {
  const t1 = makeTab("t1", "Alpha", "https://a.example", "ws-a");
  const t2 = makeTab("t2", "Beta", "https://b.example", "ws-a");
  const h = createHarness({
    spaces: [{ uuid: "ws-a", name: "Work" }],
    descriptors: [
      { id: "t1", tab: t1, workspaceId: "ws-a", url: t1.url, title: t1.label, lastAccessed: 1000, splitGroupId: null },
      { id: "t2", tab: t2, workspaceId: "ws-a", url: t2.url, title: t2.label, lastAccessed: 2000, splitGroupId: null },
    ],
  });

  h.controller.toggle(h.anchorA, "ws-a");
  const rows = h.document.querySelectorAll(".zen-tab-archive-pending-row");
  assert.equal(rows.length, 2);

  // Pressing Enter on a child icon button must NOT hijack and switch tabs
  const keepBtn = rows[0].querySelector(".zen-tab-archive-pending-icon-btn");
  const childEvent = { type: "keydown", key: "Enter", target: keepBtn, bubbles: true };
  keepBtn.dispatchEvent(childEvent);
  assert.equal(childEvent.defaultPrevented, undefined);
  assert.equal(h.selected.length, 0);
  assert.equal(h.controller.isOpen(), true);

  // Pressing Enter directly on the row itself switches to that tab and closes panel
  const rowEvent = { type: "keydown", key: "Enter", target: rows[0], bubbles: true };
  rows[0].dispatchEvent(rowEvent);
  assert.equal(rowEvent.defaultPrevented, true);
  assert.deepEqual(h.selected, [t1]);
  assert.equal(h.controller.isOpen(), false);
});

test("PendingReviewPanel Shift+click skips collapsed Space groups and survives list mutations via lastSelectedKey", () => {
  const t1 = makeTab("t1", "A1", "https://a1.example", "ws-a");
  const t2 = makeTab("t2", "B1", "https://b1.example", "ws-b");
  const t3 = makeTab("t3", "C1", "https://c1.example", "ws-c");
  const h = createHarness({
    spaces: [
      { uuid: "ws-a", name: "Space A" },
      { uuid: "ws-b", name: "Space B" },
      { uuid: "ws-c", name: "Space C" },
    ],
    descriptors: [
      { id: "t1", tab: t1, workspaceId: "ws-a", url: t1.url, title: t1.label, lastAccessed: 1000, splitGroupId: null },
      { id: "t2", tab: t2, workspaceId: "ws-b", url: t2.url, title: t2.label, lastAccessed: 2000, splitGroupId: null },
      { id: "t3", tab: t3, workspaceId: "ws-c", url: t3.url, title: t3.label, lastAccessed: 3000, splitGroupId: null },
    ],
  });

  h.controller.toggle(h.anchorA, "ws-a");
  // Switch to All Spaces
  const scopeBtns = h.document.querySelectorAll(".zen-tab-archive-pending-scope-btn");
  scopeBtns[1].dispatchEvent({ type: "click", bubbles: true });

  // Collapse middle Space (Space B)
  const spaceHeaders = h.document.querySelectorAll(".zen-tab-archive-pending-space-header");
  assert.equal(spaceHeaders.length, 3);
  spaceHeaders[1].dispatchEvent({ type: "click", bubbles: true });

  // Select Row 0 (Space A) then Shift+click Row 2 (Space C)
  const checkboxes = h.document.querySelectorAll(".zen-tab-archive-pending-row .zen-tab-archive-pending-check");
  checkboxes[0].dispatchEvent({ type: "click", shiftKey: false, bubbles: true });
  const checkboxesAfterFirst = h.document.querySelectorAll(
    ".zen-tab-archive-pending-row .zen-tab-archive-pending-check"
  );
  checkboxesAfterFirst[2].dispatchEvent({ type: "click", shiftKey: true, bubbles: true });

  // Only A1 and C1 should be selected — hidden B1 inside collapsed Space B must NOT be selected!
  const finalRows = h.document.querySelectorAll(".zen-tab-archive-pending-row");
  assert.equal(finalRows[0].classList.contains("selected"), true);
  assert.equal(finalRows[1].classList.contains("selected"), false);
  assert.equal(finalRows[2].classList.contains("selected"), true);
});

test("PendingReviewPanel auto-switch from space to all marks newly revealed tabs as seen", () => {
  const tA = makeTab("tA", "Space A tab", "https://a.example", "ws-a");
  const tB = makeTab("tB", "Space B tab", "https://b.example", "ws-b");
  const h = createHarness({
    spaces: [
      { uuid: "ws-a", name: "Space A" },
      { uuid: "ws-b", name: "Space B" },
    ],
    descriptors: [
      { id: "tA", tab: tA, workspaceId: "ws-a", url: tA.url, title: tA.label, lastAccessed: 1000, splitGroupId: null },
      { id: "tB", tab: tB, workspaceId: "ws-b", url: tB.url, title: tB.label, lastAccessed: 2000, splitGroupId: null },
    ],
  });

  h.controller.toggle(h.anchorA, "ws-a");
  assert.equal(h.seen.has(tA), true);
  assert.equal(h.seen.has(tB), false);

  // Keep tA (last tab in Space A) -> panel auto-switches to All Spaces showing tB
  const keepBtn = h.document.querySelector(".zen-tab-archive-pending-icon-btn");
  keepBtn.dispatchEvent({ type: "click", bubbles: true });

  assert.equal(h.seen.has(tB), true);
  assert.ok(h.getSyncButtonsCount() >= 2);
  // Remaining entry belongs to Space B (not active Space A), so Space B header stays visible.
  const spaceHeaders = h.document.querySelectorAll(".zen-tab-archive-pending-space-header");
  assert.equal(spaceHeaders.length, 1);
  assert.equal(
    h.document.querySelector(".zen-tab-archive-pending-space-name")?.textContent,
    "Space B"
  );
  // Inline subtitle space tag is not duplicated when the section header is shown.
  assert.equal(h.document.querySelector(".zen-tab-archive-pending-space"), null);
});

test("PendingReviewPanel auto-expands lone non-active Space when shrinking from All Spaces or reopening", () => {
  const tA = makeTab("tA", "Space A tab", "https://a.example", "ws-a");
  const tB = makeTab("tB", "Space B tab", "https://b.example", "ws-b");
  const h = createHarness({
    spaces: [
      { uuid: "ws-a", name: "Space A" },
      { uuid: "ws-b", name: "Space B" },
    ],
    descriptors: [
      { id: "tA", tab: tA, workspaceId: "ws-a", url: tA.url, title: tA.label, lastAccessed: 1000, splitGroupId: null },
      { id: "tB", tab: tB, workspaceId: "ws-b", url: tB.url, title: tB.label, lastAccessed: 2000, splitGroupId: null },
    ],
  });

  // Open in Space A, switch to All Spaces, collapse Space B, then clear Space A.
  h.controller.toggle(h.anchorA, "ws-a");
  const scopeBtns = h.document.querySelectorAll(".zen-tab-archive-pending-scope-btn");
  scopeBtns[1].dispatchEvent({ type: "click", bubbles: true });

  const headers = h.document.querySelectorAll(".zen-tab-archive-pending-space-header");
  assert.equal(headers.length, 2);
  headers[1].dispatchEvent({ type: "click", bubbles: true });
  assert.equal(
    h.document.querySelectorAll(".zen-tab-archive-pending-space-group")[1].classList.contains("collapsed"),
    true
  );

  // Keep tA -> Space B becomes the lone remaining non-active Space and must auto-expand.
  const keepBtn = h.document.querySelector(".zen-tab-archive-pending-icon-btn");
  keepBtn.dispatchEvent({ type: "click", bubbles: true });
  const remainingGroups = h.document.querySelectorAll(".zen-tab-archive-pending-space-group");
  assert.equal(remainingGroups.length, 1);
  assert.equal(remainingGroups[0].classList.contains("collapsed"), false);

  // Collapse lone Space B manually, close panel, reopen -> must reopen expanded.
  h.document.querySelector(".zen-tab-archive-pending-space-header").dispatchEvent({
    type: "click",
    bubbles: true,
  });
  assert.equal(remainingGroups[0].classList.contains("collapsed"), true);
  h.controller.close();
  h.controller.toggle(h.anchorA, "ws-a");
  assert.equal(
    h.document.querySelector(".zen-tab-archive-pending-space-group").classList.contains("collapsed"),
    false
  );
});

test("PendingReviewPanel queues rowMenu and panel reopen cleanly across async popuphidden", async () => {
  const t1 = makeTab("t1", "Alpha", "https://a.example", "ws-a");
  const t2 = makeTab("t2", "Beta", "https://b.example", "ws-a");
  const h = createHarness({
    spaces: [{ uuid: "ws-a", name: "Work" }],
    descriptors: [
      { id: "t1", tab: t1, workspaceId: "ws-a", url: t1.url, title: t1.label, lastAccessed: 1000, splitGroupId: null },
      { id: "t2", tab: t2, workspaceId: "ws-a", url: t2.url, title: t2.label, lastAccessed: 2000, splitGroupId: null },
    ],
  });

  const panel = h.document.getElementById("zen-tab-archive-pending-panel");
  const rowMenu = h.document.getElementById("zen-tab-archive-pending-row-menu");
  panel._asyncHide = true;
  rowMenu._asyncHide = true;

  h.controller.toggle(h.anchorA, "ws-a");
  const rows = h.document.querySelectorAll(".zen-tab-archive-pending-row");
  const moreBtns = rows.map(r => r.querySelectorAll(".zen-tab-archive-pending-icon-btn")[2]);

  // Open rowMenu on Row 0, then immediately open rowMenu on Row 1 while Row 0's menu is still open
  moreBtns[0].dispatchEvent({ type: "click", bubbles: true });
  assert.equal(rowMenu.state, "open");
  moreBtns[1].dispatchEvent({ type: "click", bubbles: true });
  await Promise.resolve(); // flush async popuphidden microtask

  assert.equal(rowMenu.state, "open");
  assert.equal(rows[0].hasAttribute("menu-open"), false);
  assert.equal(rows[1].hasAttribute("menu-open"), true);

  // Clicking "keep" in rowMenu must act on Row 1 (t2), NOT no-op!
  const keepItem = rowMenu.querySelector('[data-action="keep"]');
  rowMenu.dispatchEvent({ type: "command", target: keepItem, bubbles: false });
  assert.deepEqual(h.kept, [t2]);

  // Switching panel anchor while open waits for async popuphidden before opening on anchorB
  h.controller.toggle(h.anchorB, "ws-a");
  await Promise.resolve();
  assert.equal(panel.state, "open");
  assert.equal(h.anchorA.hasAttribute("open"), false);
  assert.equal(h.anchorB.hasAttribute("open"), true);
});

test("PendingReviewPanel preserves selection if archive is canceled and restores focus via stable item key", async () => {
  const t1 = makeTab("t1", "Alpha", "https://a.example", "ws-a");
  const t2 = makeTab("t2", "Beta", "https://b.example", "ws-a");
  const t3 = makeTab("t3", "Gamma", "https://c.example", "ws-a");
  let resolveArchive;
  const h = createHarness({
    spaces: [{ uuid: "ws-a", name: "Work" }],
    descriptors: [
      { id: "t1", tab: t1, workspaceId: "ws-a", url: t1.url, title: t1.label, lastAccessed: 1000, splitGroupId: null },
      { id: "t2", tab: t2, workspaceId: "ws-a", url: t2.url, title: t2.label, lastAccessed: 2000, splitGroupId: null },
      { id: "t3", tab: t3, workspaceId: "ws-a", url: t3.url, title: t3.label, lastAccessed: 3000, splitGroupId: null },
    ],
    archiveTabsImpl: () =>
      new Promise(resolve => {
        resolveArchive = resolve;
      }),
  });

  h.controller.toggle(h.anchorA, "ws-a");
  // Focus row t2 (index 1) and remove t1 -> focus must stay on tab:t2
  const rows = h.document.querySelectorAll(".zen-tab-archive-pending-row");
  rows[1].focus();
  assert.equal(h.document.activeElement.dataset.itemKey, "tab:t2");
  h.setPending([
    { id: "t2", tab: t2, workspaceId: "ws-a", url: t2.url, title: t2.label, lastAccessed: 2000, splitGroupId: null },
    { id: "t3", tab: t3, workspaceId: "ws-a", url: t3.url, title: t3.label, lastAccessed: 3000, splitGroupId: null },
  ]);
  h.controller.refreshIfOpen();
  assert.equal(h.document.activeElement.dataset.itemKey, "tab:t2");

  // Select t2 and click Archive; double-click while in-flight must be ignored
  const checks = h.document.querySelectorAll(".zen-tab-archive-pending-row .zen-tab-archive-pending-check");
  checks[0].dispatchEvent({ type: "click", bubbles: true });
  const archiveBtn = h.document.querySelector(".zen-tab-archive-pending-footer-btn.primary");
  archiveBtn.dispatchEvent({ type: "click", bubbles: true });
  archiveBtn.dispatchEvent({ type: "click", bubbles: true });
  assert.equal(h.archivedCalls.length, 1);
  assert.equal(archiveBtn.disabled, true);

  // Simulate user canceling beforeunload -> returns [] -> selection MUST remain!
  resolveArchive([]);
  await new Promise(r => setTimeout(r, 0));
  assert.equal(archiveBtn.disabled, false);
  const rowsAfterCancel = h.document.querySelectorAll(".zen-tab-archive-pending-row");
  assert.equal(rowsAfterCancel[0].classList.contains("selected"), true);
});

test("PendingReviewPanel openFromToast anchors directly below the toast on both sidebar sides", () => {
  const t1 = makeTab("t1", "Tab 1", "https://example.com/1", "ws-a");
  const h = createHarness({
    spaces: [{ uuid: "ws-a", name: "Work", icon: "" }],
    descriptors: [
      { id: "t1", tab: t1, workspaceId: "ws-a", url: t1.url, title: t1.label, lastAccessed: 1000, splitGroupId: null },
    ],
  });
  h.window.mozInnerScreenX = 100;
  h.window.mozInnerScreenY = 50;

  const toastContainer = h.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  toastContainer.setAttribute("id", "zen-toast-container");
  const toastEl = h.document.createElementNS("http://www.w3.org/1999/xhtml", "div");
  toastEl.classList.add("zen-toast");
  toastEl._messageId = "zen-tab-archive-toast-pending";
  toastEl._rect = { left: 820, top: 12, width: 320, height: 42 };
  toastContainer.appendChild(toastEl);
  h.document.documentElement.appendChild(toastContainer);

  const panel = h.document.getElementById("zen-tab-archive-pending-panel");

  // Default left sidebar -> toast sits on the right -> right-aligned ("after_end") below toast
  h.controller.openFromToast(toastEl);
  assert.deepEqual(panel._openedScreenRect, {
    position: "after_end",
    x: 920,
    y: 62,
    width: 320,
    height: 48,
  });

  // Right sidebar -> toast sits on the left -> left-aligned ("after_start") below toast
  h.controller.close();
  h.document.documentElement.setAttribute("zen-right-side", "true");
  h.controller.openFromToast();
  assert.deepEqual(panel._openedScreenRect, {
    position: "after_start",
    x: 920,
    y: 62,
    width: 320,
    height: 48,
  });

  // RTL layout flips XUL logical alignment to keep physical alignment with Zen's toast
  h.controller.close();
  h.window.getComputedStyle = () => ({ direction: "rtl" });
  h.controller.openFromToast(toastEl);
  assert.deepEqual(panel._openedScreenRect, {
    position: "after_end",
    x: 920,
    y: 62,
    width: 320,
    height: 48,
  });
  h.controller.close();
  h.document.documentElement.removeAttribute("zen-right-side");
  h.controller.openFromToast(toastEl);
  assert.deepEqual(panel._openedScreenRect, {
    position: "after_start",
    x: 920,
    y: 62,
    width: 320,
    height: 48,
  });
  h.window.getComputedStyle = () => ({ direction: "ltr" });

  // Fallback to window anchor when toast is already hidden/removed
  h.controller.close();
  toastEl.remove();
  h.controller.openFromToast();
  assert.equal(panel._openedScreenRect, null);
  assert.equal(panel._openedAnchor, h.document.documentElement);
});
