import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const managerSource = readFileSync(
  new URL("../../src/zen/spaces/ZenSpaceManager.mjs", import.meta.url),
  "utf8",
);
const creationSource = readFileSync(
  new URL("../../src/zen/spaces/ZenSpaceCreation.mjs", import.meta.url),
  "utf8",
);

function element(id = "") {
  const attributes = new Map();
  return {
    id,
    style: { removeProperty() {} },
    children: [],
    hidden: false,
    isConnected: true,
    setAttribute: (key, value) => attributes.set(key, String(value)),
    getAttribute: (key) => attributes.get(key) ?? null,
    hasAttribute: (key) => attributes.has(key),
    removeAttribute: (key) => attributes.delete(key),
    addEventListener() {},
    focus() {},
  };
}

function managerSetup() {
  const spaces = [{ uuid: "alpha" }, { uuid: "beta" }];
  const strips = new Map(
    spaces.map((space) => [space.uuid, element(space.uuid)]),
  );
  const events = [],
    moves = [],
    flushes = [];
  const scrollbox = {
    children: [...strips.values()],
    get firstChild() {
      return this.children[0] ?? null;
    },
    moveBefore(node, before) {
      moves.push(node.id);
      if (node === before) {
        return;
      }
      this.children.splice(this.children.indexOf(node), 1);
      const index = before
        ? this.children.indexOf(before)
        : this.children.length;
      this.children.splice(index, 0, node);
    },
  };
  for (const node of strips.values()) {
    Object.defineProperty(node, "nextSibling", {
      get: () =>
        scrollbox.children[scrollbox.children.indexOf(node) + 1] ?? null,
    });
    node.pinnedTabsContainer = { children: [] };
    node.tabsContainer = { children: [] };
  }
  const browser = {
    tabs: [],
    isTab: (node) => node.kind === "tab",
    isTabGroup: (node) => node.kind === "group",
    TabStateFlusher: { flush: (node) => flushes.push(node) },
  };
  const context = vm.createContext({
    window: { dispatchEvent: (event) => events.push(event.type) },
    document: {
      getElementById: (id) =>
        id === "tabbrowser-arrowscrollbox" ? scrollbox : strips.get(id),
      querySelectorAll: () => [],
    },
    ChromeUtils: {
      defineESModuleGetters(target) {
        target.ZenSpaceLock = { updateWindow() {}, isLocked: () => false };
      },
      defineLazyGetter() {},
    },
    Services: { prefs: { getBoolPref: () => false } },
    gBrowser: browser,
    gZenUIManager: { testingEnabled: false },
    CustomEvent: class {
      constructor(type) {
        this.type = type;
      }
    },
  });
  vm.runInContext(managerSource.replace(/^import .*;$/gm, ""), context);
  const manager = context.window.gZenWorkspaces;
  manager._workspaceCache = spaces;
  Object.defineProperty(manager, "activeWorkspace", { value: "beta" });
  manager.workspaceElement = (id) => strips.get(id);
  manager.getActiveWorkspaceFromCache = () => spaces[1];
  manager._organizeWorkspaceStripLocations = () => {};
  manager.updateTabsContainers = () => {};
  manager.updateWorkspacesChangeContextMenu = () => {};
  return {
    manager,
    browser,
    spaces,
    strips,
    scrollbox,
    events,
    moves,
    flushes,
  };
}

test("saving unchanged Space order avoids DOM moves while preserving metadata refresh", async () => {
  const s = managerSetup();
  s.spaces[0].name = "Renamed Space";
  await s.manager.propagateWorkspaces(s.spaces);
  assert.deepEqual(s.moves, []);
  assert.deepEqual(s.events, ["ZenWorkspacesUIUpdate"]);
});

test("a real Space reorder still moves and publishes once", async () => {
  const s = managerSetup();
  await s.manager.propagateWorkspaces([...s.spaces].reverse());
  assert.deepEqual(
    s.scrollbox.children.map((node) => node.id),
    ["beta", "alpha"],
  );
  assert.deepEqual(s.moves, ["beta"]);
  assert.deepEqual(s.events, ["ZenWorkspacesUIUpdate"]);
});

test("the empty tab flushes only after its Space or physical position changes", () => {
  const s = managerSetup();
  const empty = element("empty");
  empty.linkedBrowser = {};
  empty.setAttribute("zen-empty-tab", "true");
  empty.setAttribute("zen-workspace-id", "beta");
  const container = {
    firstChild: empty,
    insertBefore(node) {
      this.firstChild = node;
    },
  };
  Object.defineProperty(s.manager, "activeWorkspaceStrip", {
    value: container,
  });
  s.manager._emptyTab = empty;
  s.browser.tabs = [empty];
  s.manager.makeSureEmptyTabIsFirst();
  assert.equal(s.flushes.length, 0);
  empty.setAttribute("zen-workspace-id", "alpha");
  s.manager.makeSureEmptyTabIsFirst();
  assert.equal(empty.getAttribute("zen-workspace-id"), "beta");
  assert.equal(s.flushes.length, 1);
  container.firstChild = element("other");
  s.manager.makeSureEmptyTabIsFirst();
  assert.equal(container.firstChild, empty);
  assert.equal(s.flushes.length, 2);
  s.manager.makeSureEmptyTabIsFirst();
  assert.equal(s.flushes.length, 2);
});

test("all-Spaces tab enumeration preserves active-first session order, folders and Glance children", () => {
  const s = managerSetup();
  const makeTab = (id) =>
    Object.assign(element(id), {
      kind: "tab",
      querySelector() {
        throw new Error("Ordinary tabs must not search for Glances");
      },
    });
  const glance = makeTab("glance");
  const parent = makeTab("parent");
  parent.setAttribute("glance-id", "1");
  parent.querySelector = () => glance;
  const pinned = makeTab("pin"),
    grouped = makeTab("grouped"),
    other = makeTab("other");
  s.strips.get("beta").pinnedTabsContainer.children = [pinned];
  s.strips.get("beta").tabsContainer.children = [
    parent,
    { kind: "group", tabs: [grouped] },
  ];
  s.strips.get("alpha").tabsContainer.children = [other];
  s.manager._hasInitializedTabsStrip = true;
  assert.deepEqual(
    Array.from(s.manager.allStoredTabs, (tab) => tab.id),
    ["pin", "parent", "glance", "grouped", "other"],
  );
});

function creationSetup() {
  class Element {
    constructor() {
      Object.assign(this, element());
    }
    delayConnectedCallback() {
      return false;
    }
    appendChild() {
      this.fragments = (this.fragments ?? 0) + 1;
    }
    initializeAttributeInheritance() {}
    querySelector(selector) {
      if (!this.nodes.has(selector)) {
        const node = element();
        node.parentNode = node.parentElement = element();
        this.nodes.set(selector, node);
      }
      return this.nodes.get(selector);
    }
    nodes = new Map();
    remove() {
      this.isConnected = false;
    }
  }
  const listeners = new Set(),
    removed = [],
    saves = [];
  const workspace = { uuid: "new-space" };
  const commands = new Map();
  let finishSave;
  const saving = new Promise((resolve) => {
    finishSave = resolve;
  });
  const manager = {
    shouldShowContainers: false,
    getActiveWorkspace: () => workspace,
    addChangeListeners: (fn) => listeners.add(fn),
    removeChangeListeners: (fn) => listeners.delete(fn),
    async saveWorkspace(value) {
      saves.push(value);
      // A change notification can be in flight while the confirmed form is
      // still mounted, before the save and its closing animation complete.
      await Promise.all([...listeners].map((fn) => fn()));
      await saving;
    },
    removeWorkspace: (id) => removed.push(id),
    _organizeWorkspaceStripLocations() {},
    updateTabsContainers() {},
    resetEssentialsPosition() {},
  };
  let Form;
  const context = vm.createContext({
    MozXULElement: Element,
    customElements: {
      define: (_, value) => {
        Form = value;
      },
    },
    ChromeUtils: {
      defineLazyGetter() {},
      defineESModuleGetters: (lazy) => {
        lazy.ZenLibrary = { close() {} };
      },
    },
    document: {
      documentElement: element(),
      getElementById(id) {
        if (!commands.has(id)) {
          commands.set(id, element());
        }
        return commands.get(id);
      },
    },
    window: {
      docShell: {
        treeOwner: {
          QueryInterface: () => ({
            getInterface: () => ({ rollupAllPopups() {} }),
          }),
        },
      },
    },
    Ci: {},
    gReduceMotion: true,
    gNavToolbox: element(),
    gURLBar: { view: { close() {} }, handleRevert() {}, blur() {} },
    gZenVerticalTabsManager: {},
    gZenUIManager: { updateTabsToolbar() {} },
    gZenWorkspaces: manager,
    gBrowser: { tabContainer: { _invalidateCachedTabs() {} } },
  });
  vm.runInContext(creationSource, context);
  const form = new Form();
  form.setAttribute("workspace-id", workspace.uuid);
  form.parentElement = { children: [form, element("tabs")] };
  form.connectedCallback();
  form.finishSetup();
  form.inputName.value = "Saved Space";
  return { form, listeners, removed, saves, finishSave };
}

test("a confirmed Space survives change notifications during its save and ignores duplicate confirmation", async () => {
  const s = creationSetup();
  const confirmation = s.form.onCreateButtonCommand();
  await s.form.onCreateButtonCommand();
  assert.equal(s.saves.length, 1);
  assert.deepEqual(s.removed, []);
  s.finishSave();
  await confirmation;
  assert.equal(s.listeners.size, 0);
  assert.deepEqual(s.removed, []);
});

test("moving or reconnecting the creation form preserves one fragment and its registered listener", async () => {
  const s = creationSetup();
  const listener = s.form.handleZenWorkspacesChangeBind;
  s.form.connectedMoveCallback();
  s.form.connectedCallback();
  assert.equal(s.form.fragments, 1);
  assert.equal(s.form.handleZenWorkspacesChangeBind, listener);
  await s.form.handleZenWorkspacesChange();
  assert.deepEqual(s.removed, ["new-space"]);
  assert.equal(s.listeners.size, 0);
});
