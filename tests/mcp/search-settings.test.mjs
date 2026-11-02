// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

const source = await readFile(
  new URL("../../src/zen/mcp/ZenMcpSearchSettings.sys.mjs", import.meta.url),
  "utf8",
);
const uiSource = await readFile(
  new URL(
    "../../src/browser/components/preferences/zen-search-mcp.js",
    import.meta.url,
  ),
  "utf8",
);
const dataURL = (value) =>
  `data:text/javascript;base64,${Buffer.from(value).toString("base64")}`;
const adaptersURL = dataURL(
  await readFile(
    new URL("../../src/zen/mcp/ZenMcpSearchAdapters.sys.mjs", import.meta.url),
    "utf8",
  ),
);
const adapters = await import(adaptersURL);

class Prefs {
  values = new Map();
  getStringPref(key, fallback) {
    return this.values.get(key) ?? fallback;
  }
  setStringPref(key, value) {
    this.values.set(key, value);
  }
  clearUserPref(key) {
    this.values.delete(key);
  }
}

globalThis.Services = { prefs: new Prefs() };
const { SearchSettingsStore } = await import(
  dataURL(
    source.replace(
      "resource:///modules/zen/mcp/ZenMcpSearchAdapters.sys.mjs",
      adaptersURL,
    ),
  )
);
const prefName = "zen.mcp.search.adapters";
const builtin = adapters.findSearchAdapter(
  "https://www.amazon.co.jp/s?k=cable",
);

test("per-engine overrides round trip without freezing built-ins or changing URL templates", async () => {
  const prefs = new Prefs();
  const store = new SearchSettingsStore(prefs);
  assert.equal(await store.get("amazon"), null);
  await store.set("amazon", { enabled: false });
  await store.set("mercari", {
    enabled: true,
    transformSource: "rows => rows.slice(0, 2)",
  });
  assert.deepEqual(await store.get("amazon"), { enabled: false });
  assert.deepEqual(await store.get("mercari"), {
    enabled: true,
    transformSource: "rows => rows.slice(0, 2)",
  });
  const saved = JSON.parse(prefs.values.get(prefName));
  assert.equal(saved.version, 1);
  assert.deepEqual(Object.keys(saved.engines.amazon), ["enabled"]);
  const freshStore = new SearchSettingsStore(prefs);
  assert.deepEqual(await freshStore.remove("amazon"), { removed: true });
  assert.equal(await freshStore.get("amazon"), null);
  assert.equal((await freshStore.get("mercari")).enabled, true);
  await freshStore.remove("mercari");
  assert.equal(prefs.values.has(prefName), false);
});

test("custom adapters are validated and copied; editor JavaScript is never evaluated", async () => {
  assert.ok(builtin, "A real built-in Amazon descriptor exists");
  const prefs = new Prefs();
  const store = new SearchSettingsStore(prefs);
  const descriptor = structuredClone(builtin);
  const transformSource =
    "(() => { globalThis.searchSettingsExecuted = true; return rows => rows; })()";
  await store.set("amazon", {
    enabled: true,
    adapter: descriptor,
    transformSource,
  });
  descriptor.name = "changed caller object";
  const returned = await store.get("amazon");
  assert.notEqual(returned.adapter.name, descriptor.name);
  returned.adapter.name = "changed read result";
  assert.notEqual(
    (await store.get("amazon")).adapter.name,
    returned.adapter.name,
  );
  assert.equal(globalThis.searchSettingsExecuted, undefined);
  await assert.rejects(
    store.set("amazon", { enabled: true, adapter: { id: "incomplete" } }),
    { code: "search_adapter_broken" },
  );
  assert.equal((await store.get("amazon")).transformSource, transformSource);
});

test("settings reject malformed, unknown and oversized input without corrupting existing entries", async () => {
  const prefs = new Prefs();
  const store = new SearchSettingsStore(prefs);
  await store.set("safe", { enabled: true });
  const before = prefs.values.get(prefName);
  for (const value of [
    null,
    [],
    {},
    { enabled: "yes" },
    { enabled: true, searchURL: "https://example.com/?q=%s" },
    { enabled: true, transformSource: 42 },
    { enabled: true, transformSource: "a".repeat(8193) },
  ]) {
    await assert.rejects(store.set("new", value), {
      code: "search_settings_invalid",
    });
    assert.equal(prefs.values.get(prefName), before);
  }
  for (const id of ["", null, "x".repeat(257), "line\nbreak"]) {
    await assert.rejects(store.set(id, { enabled: true }), {
      code: "search_settings_invalid",
    });
  }
  await store.set("__proto__", { enabled: false });
  await store.set("constructor", { enabled: false });
  assert.deepEqual(await store.get("__proto__"), { enabled: false });
  assert.equal(Object.prototype.enabled, undefined);
});

test("corrupt or future saved formats fail explicitly and remain untouched", async () => {
  const prefs = new Prefs();
  const store = new SearchSettingsStore(prefs);
  for (const value of [
    "{",
    JSON.stringify({ version: 2, engines: {} }),
    JSON.stringify({ version: 1, engines: { broken: { enabled: 1 } } }),
    "中".repeat(90000),
  ]) {
    prefs.values.set(prefName, value);
    await assert.rejects(store.get("test"), {
      code: "search_settings_invalid",
    });
    await assert.rejects(store.set("test", { enabled: true }), {
      code: "search_settings_invalid",
    });
    assert.equal(prefs.values.get(prefName), value);
  }
});

test("entry cap and concurrent saves retain all accepted engines", async () => {
  const prefs = new Prefs();
  const store = new SearchSettingsStore(prefs);
  await Promise.all(
    Array.from({ length: 256 }, (_, index) =>
      store.set(`engine-${index}`, { enabled: true }),
    ),
  );
  assert.equal(
    Object.keys(JSON.parse(prefs.values.get(prefName)).engines).length,
    256,
  );
  await assert.rejects(store.set("overflow", { enabled: false }), {
    code: "search_settings_invalid",
  });
  assert.equal(await store.get("overflow"), null);
  assert.equal((await store.get("engine-255")).enabled, true);
});

class UiElement {
  constructor(id = "") {
    this.id = id;
    this.value = "";
    this.textContent = "";
    this.disabled = false;
    this.checked = false;
    this.dataset = {};
    this.children = [];
    this.listeners = new Map();
    this.attributes = new Map();
  }
  addEventListener(type, fn) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type, fn) {
    this.listeners.set(
      type,
      (this.listeners.get(type) ?? []).filter((item) => item !== fn),
    );
  }
  setAttribute(key, value) {
    this.attributes.set(key, value);
  }
  querySelectorAll() {
    return [];
  }
  appendChild(child) {
    this.children.push(child);
  }
  replaceChildren() {
    this.children = [];
  }
}

async function paneHarness({
  enabled = true,
  searchError,
  searchResponse,
  deferSearch = false,
} = {}) {
  const elements = new Map();
  const element = (id) => {
    if (!elements.has(id)) {
      elements.set(id, new UiElement(id));
    }
    return elements.get(id);
  };
  const browserWindow = {};
  const win = new UiElement();
  win.browsingContext = {
    top: { embedderElement: { ownerGlobal: browserWindow } },
  };
  const observers = new Set();
  const prefs = new Prefs();
  const settings = new SearchSettingsStore(prefs);
  const engine = {
    id: "amazon",
    name: "Amazon Japan",
    getSubmission: () => ({
      uri: { spec: "https://www.amazon.co.jp/s?k=test" },
    }),
  };
  const otherEngine = {
    id: "mercari",
    name: "Mercari",
    getSubmission: () => ({
      uri: { spec: "https://jp.mercari.com/search?keyword=test" },
    }),
  };
  const calls = [];
  let release;
  let notifyStarted;
  const started = new Promise((resolve) => {
    notifyStarted = resolve;
  });
  const pending = new Promise((resolve) => {
    release = resolve;
  });
  const provider = {
    async execute(toolName, args, client, signal) {
      calls.push({ name: toolName, args, client, signal });
      if (args.action === "start") {
        notifyStarted();
        if (deferSearch) {
          await pending;
        }
        if (searchError) {
          throw searchError;
        }
        if (searchResponse) {
          return searchResponse;
        }
        return {
          searchId: "owned-search",
          results: [
            {
              title: "<script>not HTML</script>",
              url: "https://example.com/item",
            },
          ],
        };
      }
      return { closed: true };
    },
    async cleanup(clientId) {
      calls.push({ cleanup: clientId });
    },
  };
  const service = {
    instanceId: "playground-epoch",
    searchTools: provider,
    async init() {},
    getStatus: () => ({ enabled }),
    getWindows: () => [browserWindow],
    windowId: (value) => {
      assert.equal(value, browserWindow);
      return "settings-window";
    },
  };
  const context = vm.createContext({
    Map,
    Set,
    AbortController,
    console,
    document: {
      getElementById: element,
      createElementNS: () => new UiElement(),
    },
    window: win,
    Services: {
      locale: { appLocaleAsBCP47: "en-US" },
      uuid: { generateUUID: () => "test-settings-client" },
      obs: {
        addObserver: (value) => observers.add(value),
        removeObserver: (value) => observers.delete(value),
      },
    },
    ChromeUtils: {
      importESModule: (spec) => {
        if (spec.includes("SearchSettings")) {
          return { ZenMcpSearchSettings: settings };
        }
        if (spec.includes("SearchAdapters")) {
          return adapters;
        }
        if (spec.includes("SearchService")) {
          return {
            SearchService: {
              getVisibleEngines: async () => [engine, otherEngine],
            },
          };
        }
        if (spec.includes("ZenMcpService")) {
          return { ZenMcpService: service };
        }
        throw new Error(spec);
      },
    },
  });
  vm.runInContext(uiSource, context);
  const pane = context.gZenSearchMcpPane;
  await pane.init();
  return {
    pane,
    element,
    prefs,
    settings,
    calls,
    observers,
    win,
    release,
    started,
  };
}

test("settings pane initializes once, saves built-in without freezing it and restores overrides", async () => {
  const { pane, element, settings, observers, win } = await paneHarness();
  await pane.init();
  assert.equal(observers.size, 1);
  assert.equal(element("zenMcpSearchSave").listeners.get("click").length, 1);
  assert.equal(element("zenMcpSearchEngine").children.length, 2);
  assert.equal(element("zenMcpSearchEnabled").checked, true);
  await pane._save();
  assert.deepEqual(await settings.get("amazon"), { enabled: true });
  const descriptor = JSON.parse(element("zenMcpSearchAdapter").value);
  descriptor.name = "My custom adapter";
  element("zenMcpSearchAdapter").value = JSON.stringify(descriptor);
  await pane._save();
  assert.equal(
    (await settings.get("amazon")).adapter.name,
    "My custom adapter",
  );
  await settings.remove("amazon");
  await pane._selectEngine("amazon");
  assert.equal(
    JSON.parse(element("zenMcpSearchAdapter").value).name,
    builtin.name,
  );
  pane.destroy();
  pane.destroy();
  assert.equal(observers.size, 0);
  assert.ok([...win.listeners.values()].every((list) => !list.length));
});

test("engine switching preserves unsaved drafts independently", async () => {
  const { pane, element } = await paneHarness();
  element("zenMcpSearchTransform").value = "rows => rows.slice(0, 1)";
  pane._rememberDraft();
  await pane._selectEngine("mercari");
  assert.equal(element("zenMcpSearchTransform").value, "");
  await pane._selectEngine("amazon");
  assert.equal(
    element("zenMcpSearchTransform").value,
    "rows => rows.slice(0, 1)",
  );
  pane.destroy();
});

test("preview uses explicit owning window, renders text, closes owned search and cleans client", async () => {
  const { pane, element, calls } = await paneHarness();
  element("zenMcpSearchQuery").value = "usb c cable";
  await pane._test();
  assert.equal(calls[0].args.windowId, "settings-window");
  assert.equal(calls[0].args.engineId, "amazon");
  assert.equal(calls[0].args.action, "start");
  assert.equal(calls[1].args.action, "close");
  assert.equal(calls[1].args.searchId, "owned-search");
  assert.equal(calls[1].client.id, calls[0].client.id);
  assert.equal(calls[2].cleanup, calls[0].client.id);
  assert.ok(
    element("zenMcpSearchOutput").textContent.includes(
      "<script>not HTML</script>",
    ),
  );
  assert.equal(element("zenMcpSearchOutput").innerHTML, undefined);
  pane.destroy();
});

test("disabled MCP and adapter errors are readable and never silently enable the service", async () => {
  const disabled = await paneHarness({ enabled: false });
  disabled.element("zenMcpSearchQuery").value = "test";
  await disabled.pane._run(() => disabled.pane._test());
  assert.match(
    disabled.element("zenMcpSearchStatus").textContent,
    /Enable the MCP server/,
  );
  assert.equal(disabled.calls.length, 0);
  assert.equal(disabled.prefs.values.size, 0);
  disabled.pane.destroy();
  const failure = new Error("The result layout changed; repair the adapter");
  failure.code = "search_adapter_broken";
  const broken = await paneHarness({ searchError: failure });
  broken.element("zenMcpSearchQuery").value = "test";
  await broken.pane._run(() => broken.pane._test());
  assert.match(
    broken.element("zenMcpSearchStatus").textContent,
    /search_adapter_broken:.*repair the adapter/,
  );
  assert.equal(broken.calls.at(-1).cleanup, broken.calls[0].client.id);
  broken.pane.destroy();
});

test("MCP error envelopes are unwrapped, diagnosed and their owned search is closed", async () => {
  const failure = {
    searchId: "broken-search",
    error: {
      code: "search_adapter_broken",
      message: "Repair the title selector",
    },
    adapterId: "amazon-jp",
  };
  const { pane, element, calls } = await paneHarness({
    searchResponse: {
      __mcpResult: true,
      isError: true,
      structuredContent: failure,
      content: [],
    },
  });
  element("zenMcpSearchQuery").value = "test";
  await pane._test();
  assert.deepEqual(
    JSON.parse(element("zenMcpSearchOutput").textContent),
    failure,
  );
  assert.match(
    element("zenMcpSearchStatus").textContent,
    /search_adapter_broken: Repair the title selector/,
  );
  assert.equal(element("zenMcpSearchStatus").attributes.get("role"), "alert");
  assert.equal(calls[1].args.searchId, "broken-search");
  assert.equal(calls[2].cleanup, calls[0].client.id);
  pane.destroy();
});

test("pagehide aborts pending preview, releases client and prevents late UI writes", async () => {
  const { pane, element, calls, release, observers, started } =
    await paneHarness({
      deferSearch: true,
    });
  element("zenMcpSearchQuery").value = "test";
  const testPromise = pane._test();
  await started;
  assert.equal(calls[0].args.action, "start");
  pane.destroy();
  assert.equal(calls[0].signal.aborted, true);
  assert.equal(observers.size, 0);
  release();
  await testPromise;
  assert.equal(element("zenMcpSearchOutput").textContent, "");
  assert.ok(calls.some((call) => call.cleanup));
});

test("preview resolves the owning chrome window without legacy ownerGlobal", async () => {
  for (const ownerAPI of ["documentGlobal"]) {
    const h = await paneHarness();
    const browser = h.win.browsingContext.top.embedderElement;
    const chromeWindow = browser.ownerGlobal;
    delete browser.ownerGlobal;
    if (ownerAPI === "documentGlobal") {
      browser.documentGlobal = chromeWindow;
    } else {
      browser.ownerDocument = { defaultView: chromeWindow };
    }
    h.element("zenMcpSearchQuery").value = "cable";
    await h.pane._test();
    assert.equal(h.calls[0].args.windowId, "settings-window");
    assert.equal(h.calls[1].args.action, "close");
    h.pane.destroy();
  }
});
