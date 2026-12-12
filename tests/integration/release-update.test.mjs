// Source-level integration regressions against current canonical patches.
// The helper applies each patch to pinned pristine Gecko before exercising it.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const pristine = process.env.ZEN_TEST_GECKO_SOURCE_ROOT;

const scratch = mkdtempSync(join(tmpdir(), "zen161-leaf1-"));
function writePristine(directory, target) {
  const out = join(directory, target);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(
    out,
    pristine
      ? readFileSync(join(pristine, target))
      : execFileSync("git", ["show", `HEAD:${target}`], {
          cwd: join(root, "engine"),
        }),
  );
  return out;
}
function source(patch, target) {
  const out = writePristine(scratch, target);
  execFileSync("git", ["apply", "--"], {
    cwd: scratch,
    input: readFileSync(join(root, patch)),
  });
  return readFileSync(out, "utf8");
}
let store, tabs, customKeys, menu, migration;
try {
  migration = source(
    "src/browser/components/migration/MigrationUtils-sys-mjs.patch",
    "browser/components/migration/MigrationUtils.sys.mjs",
  );
  store = source(
    "src/browser/components/sessionstore/SessionStore-sys-mjs.patch",
    "browser/components/sessionstore/SessionStore.sys.mjs",
  );
  tabs = source(
    "src/browser/components/tabbrowser/Tabbrowser-sys-mjs.patch",
    "browser/components/tabbrowser/Tabbrowser.sys.mjs",
  );
  customKeys = source(
    "src/browser/components/customkeys/CustomKeys-sys-mjs.patch",
    "browser/components/customkeys/CustomKeys.sys.mjs",
  );
  menu = source(
    "src/browser/base/content/nsContextMenu-sys-mjs.patch",
    "browser/base/content/nsContextMenu.sys.mjs",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
// Method boundaries use the class indentation, so nested blocks stay intact.
function method(source, name) {
  const start = source.indexOf(`  ${name}(`);
  assert.notEqual(start, -1, `Missing method ${name}`);
  const end = source.indexOf("\n  }", start);
  assert.notEqual(end, -1);
  return source.slice(start + 2, end + 4);
}
function collectWindow() {
  const methodSource = method(store, "#collectWindowData").replaceAll("#", "_");
  return vm.runInNewContext(`({ ${methodSource} })._collectWindowData`, {
    Map,
    Cu: { cloneInto: (value) => value },
    lazy: {
      TabState: { collect: (tab) => ({ id: tab.id }) },
      TabGroupState: { collect: (group) => group },
    },
    TAB_CUSTOM_VALUES: new Map(),
    DirtyWindows: { remove() {} },
  });
}
test("Surfer removes unsupported AI controls on both fresh and repeated imports", () => {
  const cwd = mkdtempSync(join(tmpdir(), "zen-ai-import-"));
  try {
    const out = writePristine(
      cwd,
      "browser/components/preferences/config/aiFeatures.mjs",
    );
    const patch = join(
      root,
      "src/browser/components/preferences/config/aiFeatures-mjs.patch",
    );
    const flags = ["--ignore-space-change", "--ignore-whitespace", patch];
    const original = readFileSync(out, "utf8");
    const controls =
      /supportPage: "(pdf-alt-text|how-use-ai-enhanced-tab-groups|use-link-previews-firefox)"/g;
    assert.equal(original.match(controls)?.length, 3);
    let first;
    for (const pass of [0, 1]) {
      // Surfer always attempts a reverse apply, even on an unpatched tree.
      const reverse = spawnSync("git", ["apply", "-R", ...flags], { cwd });
      assert.equal(reverse.status, pass === 0 ? 1 : 0);
      assert.equal(readFileSync(out, "utf8"), original);
      execFileSync("git", ["apply", ...flags], { cwd });
      const result = readFileSync(out, "utf8");
      assert.doesNotMatch(result, controls);
      assert.match(result, /supportPage: "speech-recognition-firefox"/);
      assert.match(result, /id: "smartWindowFieldset"/);
      first ??= result;
      assert.equal(result, first);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("Arc and Dia both route through Zen's Spaces migrators", () => {
  const entries = migration.match(
    /(?:Arc|Dia)ProfileMigrator: \{\s*moduleURI: "resource:\/\/\/modules\/zen\/ZenProfileMigrators\.sys\.mjs"/g,
  );
  assert.deepEqual(
    entries?.map((entry) => entry.split(":")[0]).sort(),
    ["ArcProfileMigrator", "DiaProfileMigrator"],
  );
});

test("native SessionStore window IDs return null for an unregistered window", () => {
  const getId = vm.runInNewContext(
    `({ ${method(store, "getWindowId").replaceAll("#", "_")} }).getWindowId`,
  );
  const registered = {};
  const host = { _windowIds: new Map([[registered, "native-window-id"]]) };
  assert.equal(getId.call(host, registered), "native-window-id");
  assert.equal(getId.call(host, {}), null);
});
function collectScenario({
  tabs,
  stored,
  selected,
  firefoxView = null,
  tabboxIndex = 99,
}) {
  const window = {
    gBrowser: {
      tabs,
      selectedTab: selected,
      tabbox: { selectedIndex: tabboxIndex },
      tabGroups: [],
      splitViews: [],
    },
    gZenWorkspaces: {
      allStoredTabs: stored,
      activeWorkspace: "space-b",
      getWorkspacesForSessionStore: () => ["space-a", "space-b"],
    },
    FirefoxViewHandler: { tab: firefoxView },
  };
  const winData = {};
  const host = {
    _isWindowLoaded: () => true,
    _windows: { id: winData },
    _windowIds: new Map([[window, "id"]]),
    _lastSessionWindowIds: new Map(),
    _updateWindowFeatures() {},
  };
  collectWindow().call(host, window);
  return winData;
}
test("saved selected index follows stored Space ordering and excludes the empty placeholder", () => {
  const empty = { id: "empty" },
    first = { id: "first" },
    selected = { id: "selected" };
  const result = collectScenario({
    tabs: [empty, selected, first],
    stored: [first, selected],
    selected,
    tabboxIndex: 1,
  });
  assert.deepEqual(
    Array.from(result.tabs, (tab) => tab.id),
    ["first", "selected"],
  );
  assert.equal(result.selected, 2);
  assert.equal(result.activeZenSpace, "space-b");
});
test("Firefox View is excluded from the saved ordinal; internal empty selection saves zero", () => {
  const first = { id: "first" },
    firefoxView = { id: "view" },
    selected = { id: "selected" },
    empty = { id: "empty" };
  const withView = collectScenario({
    tabs: [empty, first, firefoxView, selected],
    stored: [first, firefoxView, selected],
    selected,
    firefoxView,
    tabboxIndex: 3,
  });
  assert.equal(withView.selected, 2);
  const withEmpty = collectScenario({
    tabs: [empty, first],
    stored: [first],
    selected: empty,
    tabboxIndex: 0,
  });
  assert.equal(withEmpty.selected, 0);
});
test("Cmd/Ctrl indexed tab selection skips Glance and preserves negative/clamped indices and event consumption", () => {
  const select = vm.runInNewContext(
    `({ ${method(tabs, "selectTabAtIndex")} }).selectTabAtIndex`,
  );
  const tab = (id) => ({
    id,
    hasAttribute: (name) => name === "zen-glance-tab" && id === "glance",
  });
  const one = tab("one"),
    glance = tab("glance"),
    two = tab("two");
  const selected = [];
  const host = {
    visibleTabs: [one, glance, two],
    setSelectedTab: (value, metrics) => selected.push([value, metrics]),
  };
  let consumed = 0;
  select.call(host, 1, {
    metricsContext: "keyboard",
    event: {
      preventDefault: () => consumed++,
      stopPropagation: () => consumed++,
    },
  });
  select.call(host, -1);
  select.call(host, 99);
  select.call(host, -99);
  assert.deepEqual(
    selected.map(([value]) => value.id),
    ["two", "two", "two", "one"],
  );
  assert.equal(selected[0][1], "keyboard");
  assert.equal(consumed, 2);
});
function shortcutHarness(systemAssigned = false) {
  const attrs = new Map([
    ["key", systemAssigned ? "P" : "K"],
    ["modifiers", "accel"],
  ]);
  if (systemAssigned) {
    attrs.set("data-has-system-shortcut", "true");
    attrs.set("data-builtin-key", "K");
    attrs.set("data-builtin-modifiers", "accel");
  }
  const element = {
    tagName: "key",
    id: "test",
    hasAttribute: (key) => attrs.has(key),
    getAttribute: (key) => attrs.get(key) || "",
    setAttribute: (key, value) => attrs.set(key, value),
    removeAttribute: (key) => attrs.delete(key),
  };
  const window = {
    closed: false,
    document: {
      body: {},
      getElementById: (id) => (id === "test" ? element : null),
      getElementsByTagName: () => [],
      querySelectorAll: () => [element],
    },
    MutationObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  let configuration;
  const sandbox = {
    PathUtils: {
      profileDir: "/synthetic",
      join: (...parts) => parts.join("/"),
    },
    ChromeUtils: {
      defineESModuleGetters: (lazy) => {
        lazy.ZenKeyboardShortcuts = { migrateLegacyShortcuts: async () => {} };
      },
    },
    JSONFile: class {
      constructor() {
        configuration = this;
        this.data = {};
      }
      async load() {}
      saveSoon() {}
    },
  };
  const text = customKeys
    .replace(/^import .*;\n/gm, "")
    .replace("export const CustomKeys", "const CustomKeys");
  const api = vm.runInNewContext(text + "\nCustomKeys;", sandbox);
  api.initWindow(window);
  return { api, attrs, element, configuration };
}
test("website-conflict customization preserves a macOS System Settings override and its builtin shortcut", async () => {
  const { api, attrs, element, configuration } = shortcutHarness(true);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(api.isSystemAssigned(element), true);
  api.setZenConflict("test", "website");
  assert.equal(api.getZenConflict("test"), "website");
  assert.equal(attrs.get("key"), "P");
  assert.equal(attrs.get("data-builtin-key"), "K");
  assert.equal(
    attrs.get("zen-website-conflict"),
    "website",
    "native command policy remains on the effective key element",
  );
  assert.equal(attrs.has("data-builtin-zen-website-conflict"), false);
  assert.equal(configuration.data.test.key, "K");
  api.setZenConflict("test", null);
  assert.equal(api.getZenConflict("test"), undefined);
  assert.equal(attrs.get("key"), "P");
  assert.equal(attrs.has("zen-website-conflict"), false);
  assert.equal(attrs.get("data-builtin-key"), "K");
});
test("clearing a shortcut removes its conflict choice and reset restores the default", async () => {
  const { api, attrs } = shortcutHarness();
  await new Promise((resolve) => setImmediate(resolve));
  api.setZenConflict("test", "zen");
  api.changeKey("test", { key: "J", modifiers: "accel" });
  assert.equal(api.getZenConflict("test"), "zen");
  assert.equal(attrs.get("key"), "J");
  api.clearKey("test");
  assert.equal(api.getZenConflict("test"), undefined);
  assert.equal(attrs.has("key"), false);
  api.setZenConflict("test", "website");
  assert.equal(attrs.has("key"), false, "a cleared shortcut must stay cleared");
  api.resetKey("test");
  assert.equal(attrs.get("key"), "K");
  assert.equal(attrs.get("modifiers"), "accel");
});
test("Firefox161 selection highlight and full-page translation coexist in the executed menu path", () => {
  const start = menu.indexOf("    this.showAndFormatSearchContextItem();");
  const end = menu.indexOf("    lazy.GenAI.buildAskChatMenu(", start);
  assert.notEqual(start, -1);
  assert.notEqual(end, -1);
  const block = vm.runInNewContext(
    `function run() { ${menu.slice(start, end)} } run;`,
    { lazy: { GenAI: { canTurnOnSelectionMenu: () => true } } },
  );
  for (const selected of [true, false]) {
    const calls = [];
    block.call({
      isTextSelected: selected,
      onTextInput: false,
      window: {},
      showAndFormatSearchContextItem: () => calls.push("search"),
      showTranslateSelectionItem: () => calls.push("selection"),
      showTranslatePageItem: () => calls.push("page"),
      showItem: (id, shown) => calls.push([id, shown]),
    });
    assert.deepEqual(calls, [
      "search",
      "selection",
      "page",
      ["context-turn-on-highlight-menu", selected],
    ]);
  }
});
