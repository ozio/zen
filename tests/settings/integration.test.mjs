import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL("../../src/zen/settings/ZenSettingsWindow.mjs", import.meta.url),
  "utf8",
);

function element() {
  const listeners = new Map();
  return {
    dataset: {},
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
    fire(type) {
      return listeners.get(type)?.();
    },
    toggleAttribute(name, on) {
      this[name] = on;
    },
  };
}

test("MCP and search adapter actions use the new Firefox-settings links alongside the parented About action", () => {
  const actions = [
    "open-mcp-settings",
    "open-search-adapters",
    "open-privacy-settings",
    "open-about",
  ];
  const buttons = new Map(
    actions.map((action) => [
      action,
      Object.assign(element(), { dataset: { action } }),
    ]),
  );
  const calls = [];
  let click;
  const win = {
    openPreferences: (pane) => calls.push(["preferences", pane]),
    close: () => calls.push(["close"]),
    openDialog: (...args) => calls.push(["dialog", ...args]),
  };
  const context = vm.createContext({
    window: win,
    document: {
      querySelectorAll: (selector) => {
        const name = selector.match(/data-action="([^"]+)"/)[1];
        return buttons.has(name) ? [buttons.get(name)] : [];
      },
      addEventListener: (type, fn) => {
        assert.equal(type, "click");
        click = fn;
      },
    },
    Services: { wm: { getEnumerator: () => [] } },
    lazy: { AppConstants: { platform: "macosx" } },
    kDonateURL: "https://www.zen-browser.app/donate",
  });
  // Exercise the actual integrated action map and About implementation.
  const methods = source.slice(
    source.indexOf("  #openAboutAsChild()"),
    source.lastIndexOf("\n}"),
  );
  vm.runInContext(
    `class Harness { sections = {}; constructor() { this.#initActions(); } ${methods} }\nnew Harness();`,
    context,
  );
  for (const [action, pane] of [
    ["open-mcp-settings", "paneZenMcp"],
    ["open-search-adapters", "paneSearch"],
    ["open-privacy-settings", "panePrivacy"],
  ]) {
    calls.length = 0;
    const button = buttons.get(action);
    assert.equal(button["data-opens-preferences"], true);
    click({ target: { closest: () => button } });
    assert.deepEqual(calls, [["preferences", pane], ["close"]]);
  }
  calls.length = 0;
  click({ target: { closest: () => buttons.get("open-about") } });
  assert.deepEqual(calls, [
    [
      "dialog",
      "chrome://browser/content/zen-components/windows/zen-about.xhtml",
      "",
      "chrome,centerscreen,resizable=no,minimizable=no",
    ],
  ]);
});

test("inverted boolean and integer toggles commit the values used by the new Tabs and Performance controls", () => {
  const values = new Map([
    ["browser.tabs.loadInBackground", true],
    ["browser.link.open_newwindow", 2],
  ]);
  const prefs = {
    PREF_BOOL: 128,
    PREF_INT: 64,
    PREF_STRING: 32,
    PREF_INVALID: 0,
    getPrefType: (name) => (typeof values.get(name) === "boolean" ? 128 : 64),
    getBoolPref: (name) => values.get(name),
    getIntPref: (name) => values.get(name),
    setBoolPref: (name, value) => values.set(name, value),
    setIntPref: (name, value) => values.set(name, value),
    prefIsLocked: () => false,
  };
  const context = vm.createContext({ Services: { prefs } });
  vm.runInContext(
    source.slice(
      source.indexOf("class ZenSettingsPref"),
      source.indexOf("class nsZenSettingsWindow"),
    ) + "\nglobalThis.Pref = ZenSettingsPref;",
    context,
  );
  for (const [name, on, off, initial] of [
    ["browser.tabs.loadInBackground", "false", "true", true],
    ["browser.link.open_newwindow", "3", "2", 2],
  ]) {
    const toggle = {
      localName: "moz-toggle",
      dataset: { pref: name, prefOn: on, prefOff: off },
    };
    const pref = new context.Pref(toggle);
    pref.render();
    assert.equal(toggle.pressed, false);
    toggle.pressed = true;
    pref.commit();
    assert.equal(
      values.get(name),
      name === "browser.tabs.loadInBackground" ? false : 3,
    );
    toggle.pressed = false;
    pref.commit();
    assert.equal(values.get(name), initial);
  }
});

test("Links and shortcut controls share explicit routing choices and opening Settings never changes an unset fallback", () => {
  const linksSource = readFileSync(
    new URL(
      "../../src/zen/settings/sections/ZenSettingsLinks.mjs",
      import.meta.url,
    ),
    "utf8",
  );
  const shortcutsSource = readFileSync(
    new URL(
      "../../src/zen/settings/sections/ZenSettingsShortcuts.mjs",
      import.meta.url,
    ),
    "utf8",
  );
  const ids = [
    "zen-settings-little-external-links",
    "zen-settings-glance-trigger",
    "zen-settings-glance-trigger-label",
    "zen-settings-shortcuts-little-global",
    "zen-settings-shortcuts-little-links",
    "zen-settings-shortcuts-little",
    "zen-settings-shortcuts-little-global-label",
  ];
  const elements = new Map(ids.map((id) => [id, element()]));
  let stored;
  let saves = 0;
  const manager = {
    getDefaultExternalRoute: () => stored ?? "first-space",
    setDefaultExternalRoute: (route) => {
      stored = route;
    },
    saveRoutes: () => saves++,
  };
  const modules = {
    gZenSpaceRoutingManager: manager,
    BrowserWindowTracker: { getTopWindow: () => null },
  };
  const settings = { watchPrefs: (_, fn) => fn() };
  const context = vm.createContext({
    document: {
      getElementById: (id) => elements.get(id),
      l10n: { setAttributes() {} },
    },
    Services: {
      appinfo: { OS: "Darwin" },
      prefs: {
        getStringPref: () => "none",
        getBoolPref: () => false,
        prefIsLocked: () => false,
      },
    },
    ChromeUtils: {
      defineESModuleGetters: (lazy, entries) => {
        for (const name of Object.keys(entries)) lazy[name] = modules[name];
      },
    },
    settings,
  });
  vm.runInContext(
    linksSource.replace("export class", "class") +
      "\nglobalThis.links = new ZenSettingsLinks(settings);",
    context,
  );
  context.links.onPaneShown("links");
  assert.equal(
    stored,
    undefined,
    "Reading first-Space must not materialize a default",
  );
  assert.equal(saves, 0);
  // Use the actual shortcut little-window controls without unrelated recorder UI.
  const shortcutMethods = shortcutsSource.slice(
    shortcutsSource.indexOf("  #initLittleWindow()"),
    shortcutsSource.indexOf("  #initConflicts()"),
  );
  vm.runInContext(
    `class ShortcutHarness {
    get #selectedShortcutRow() { return { dataset: { id: "zen-new-little-window", shortcut: "⌥⌘N" } }; }
    constructor() { this.settings = settings; this.#initLittleWindow(); }
    refresh() { this.#updateLittleWindow(); }
    ${shortcutMethods}
  }\nconst kGlobalShortcutsPref = "zen.keyboard.global-shortcuts.enabled"; const kLittleWindowKey = "zen-new-little-window"; globalThis.shortcuts = new ShortcutHarness();`,
    context,
  );
  const links = elements.get("zen-settings-little-external-links");
  const shortcut = elements.get("zen-settings-shortcuts-little-links");
  stored = "work";
  context.links.onPaneShown("links");
  context.shortcuts.refresh();
  assert.equal(links.pressed, false);
  assert.equal(shortcut.checked, false);
  assert.equal(
    stored,
    "work",
    "Merely viewing either control preserves a specific Space",
  );
  links.pressed = true;
  links.fire("toggle");
  context.shortcuts.refresh();
  assert.equal(shortcut.checked, true);
  assert.equal(stored, "little-window");
  shortcut.checked = false;
  shortcut.fire("change");
  context.links.onPaneShown("links");
  assert.equal(links.pressed, false);
  assert.equal(
    stored,
    "most-recent-space",
    "Turning LittleZen off is an explicit upstream choice",
  );
  assert.equal(saves, 2);
});
