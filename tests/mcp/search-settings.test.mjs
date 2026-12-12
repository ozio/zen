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
    this.hidden = false;
    this.parentElement = null;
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
  getAttribute(key) {
    return this.attributes.get(key) ?? null;
  }
  dispatchEvent(event) {
    for (const fn of this.listeners.get(event.type) ?? []) {
      fn(event);
    }
  }
  querySelectorAll(selector) {
    const matches = [];
    for (const child of this.children) {
      if (
        (selector.startsWith("#") && child.id === selector.slice(1)) ||
        (selector === 'setting-pane[data-category="paneSearch"]' &&
          child.localName === "setting-pane" &&
          child.getAttribute("data-category") === "paneSearch")
      ) {
        matches.push(child);
      }
      matches.push(...child.querySelectorAll(selector));
    }
    return matches;
  }
  querySelector(selector) {
    return this.querySelectorAll(selector)[0] ?? null;
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, before) {
    child.remove();
    const index = before ? this.children.indexOf(before) : this.children.length;
    assert.ok(index >= 0);
    this.children.splice(index, 0, child);
    child.parentElement = this;
    return child;
  }
  remove() {
    if (this.parentElement) {
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
    }
  }
  get nextSibling() {
    const siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) + 1] ?? null;
  }
  get previousElementSibling() {
    const siblings = this.parentElement?.children ?? [];
    return siblings[siblings.indexOf(this) - 1] ?? null;
  }
  replaceChildren() {
    for (const child of [...this.children]) {
      child.remove();
    }
  }
}

async function paneHarness({
  enabled = true,
  searchError,
  searchResponse,
  deferSearch = false,
  modern = false,
  autoInit = !modern,
  category = "paneSearch",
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
  win.gLastCategory = { category };
  win.browsingContext = {
    top: { embedderElement: { ownerGlobal: browserWindow } },
  };
  const observers = new Map();
  const notify = (subject, topic) => {
    for (const observer of [...(observers.get(topic) ?? [])]) {
      observer.observe(subject, topic);
    }
  };
  const doc = new UiElement("document");
  const main = element("mainPrefPane");
  doc.appendChild(main);
  const group = element("zenMcpSearchGroup");
  group.setAttribute("data-category", "paneSearch");
  group.hidden = true;
  for (const id of [
    "zenMcpSearchEngine",
    "zenMcpSearchEnabled",
    "zenMcpSearchAdapter",
    "zenMcpSearchAdapterStatus",
    "zenMcpSearchTransform",
    "zenMcpSearchSave",
    "zenMcpSearchReset",
    "zenMcpSearchQuery",
    "zenMcpSearchTest",
    "zenMcpSearchStatus",
    "zenMcpSearchOutput",
  ]) {
    group.appendChild(element(id));
  }
  const template = element("template-zenMcpSearch");
  template.content = new UiElement("template-content");
  const classicNativeGroup = element("oneClickSearchProvidersGroup");
  classicNativeGroup.appendChild(element("engineList"));
  template.content.appendChild(classicNativeGroup);
  const nativePane = element("nativeSearchPane");
  nativePane.localName = "setting-pane";
  nativePane.setAttribute("data-category", "paneSearch");
  nativePane.appendChild(element("nativeLitSection"));
  if (modern) {
    template.content.appendChild(group);
    main.appendChild(template);
    main.appendChild(nativePane);
  } else {
    main.appendChild(group);
  }
  doc.getElementById = (id) => doc.querySelector(`#${id}`);
  doc.createElementNS = () => new UiElement();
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
    document: doc,
    window: win,
    Services: {
      locale: { appLocaleAsBCP47: "en-US" },
      uuid: { generateUUID: () => "test-settings-client" },
      obs: {
        addObserver: (value, topic) => {
          const registered = observers.get(topic) ?? new Set();
          registered.add(value);
          observers.set(topic, registered);
        },
        removeObserver: (value, topic) => {
          const registered = observers.get(topic);
          assert.ok(
            registered?.delete(value),
            `Registered observer for ${topic} exists`,
          );
          if (!registered.size) {
            observers.delete(topic);
          }
        },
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
  if (autoInit) {
    await pane.init();
  }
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
    doc,
    main,
    group,
    template,
    nativePane,
    classicNativeGroup,
    notify,
  };
}

test("settings pane initializes once, saves built-in without freezing it and restores overrides", async () => {
  const { pane, element, settings, observers, win } = await paneHarness();
  await pane.init();
  assert.equal(observers.size, 2);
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

test("redesigned Search notification mounts only the MCP group in its own window", async () => {
  const h = await paneHarness({ modern: true });
  const nativeChildren = [...h.nativePane.children];
  assert.equal(h.doc.getElementById("zenMcpSearchGroup"), null);
  assert.equal(h.pane._initialized, false);
  assert.equal(
    h.observers.size,
    1,
    "Observer is registered before either pane initializes",
  );
  await h.pane.init();
  assert.equal(
    h.pane._initialized,
    false,
    "Inactive legacy template is not force-instantiated",
  );
  h.notify({}, "search-pane-loaded");
  assert.equal(h.doc.getElementById("zenMcpSearchGroup"), null);
  h.notify(h.win, "search-pane-loaded");
  await h.pane._initPromise;
  assert.equal(h.doc.getElementById("zenMcpSearchGroup"), h.group);
  assert.equal(h.group.parentElement, h.main);
  assert.equal(h.group.previousElementSibling, h.nativePane);
  assert.equal(h.group.hidden, false);
  assert.deepEqual(
    h.nativePane.children,
    nativeChildren,
    "Lit-managed native content is untouched",
  );
  assert.deepEqual(h.template.content.children, [h.classicNativeGroup]);
  assert.equal(
    h.doc.getElementById("engineList"),
    null,
    "Native Search shortcuts are not duplicated from legacy template",
  );
  assert.equal(h.element("zenMcpSearchEngine").children.length, 2);
  h.pane.destroy();
});

test("Firefox 162 mounts the editor once on paneshown without a legacy Search script", async () => {
  const h = await paneHarness({ modern: true });
  const show = (category) =>
    h.doc.dispatchEvent({ type: "paneshown", detail: { category } });
  show("paneGeneral");
  assert.equal(h.pane._initialized, false);
  show("paneSearch");
  await h.pane._initPromise;
  assert.equal(h.group.previousElementSibling, h.nativePane);
  assert.equal(h.element("zenMcpSearchEngine").children.length, 2);
  h.element("zenMcpSearchTransform").value = "rows => rows.slice(0, 1)";
  show("paneGeneral");
  assert.equal(h.group.hidden, true);
  show("paneSearch");
  assert.equal(h.group.hidden, false);
  assert.equal(h.main.querySelectorAll("#zenMcpSearchGroup").length, 1);
  assert.equal(
    h.element("zenMcpSearchTransform").value,
    "rows => rows.slice(0, 1)",
  );
  h.pane.destroy();
});

test("modern Search remount notifications and native rerenders preserve one initialized editor", async () => {
  const h = await paneHarness({ modern: true });
  h.notify(h.win, "search-pane-loaded");
  await h.pane._initPromise;
  h.element("zenMcpSearchTransform").value = "rows => rows.slice(0, 1)";
  h.nativePane.replaceChildren();
  const replacement = new UiElement("replacement-native-section");
  h.nativePane.appendChild(replacement);
  h.notify(h.win, "search-pane-loaded");
  h.notify(h.win, "search-pane-loaded");
  await h.pane.init();
  assert.equal(h.main.querySelectorAll("#zenMcpSearchGroup").length, 1);
  assert.equal(h.element("zenMcpSearchSave").listeners.get("click").length, 1);
  assert.equal(h.element("zenMcpSearchEngine").children.length, 2);
  assert.equal(
    h.element("zenMcpSearchTransform").value,
    "rows => rows.slice(0, 1)",
  );
  assert.deepEqual(h.nativePane.children, [replacement]);
  assert.equal(h.observers.size, 2);
  h.pane.destroy();
});

test("modern editor follows category visibility without overriding settings search results", async () => {
  const h = await paneHarness({ modern: true, category: "paneGeneral" });
  h.notify(h.win, "search-pane-loaded");
  await h.pane._initPromise;
  assert.equal(h.group.hidden, true);
  h.doc.dispatchEvent({
    type: "paneshown",
    detail: { category: "paneSearch" },
  });
  assert.equal(h.group.hidden, false);
  h.doc.dispatchEvent({
    type: "paneshown",
    detail: { category: "paneGeneral" },
  });
  assert.equal(h.group.hidden, true);
  h.group.hidden = false;
  h.doc.dispatchEvent({
    type: "paneshown",
    detail: { category: "paneSearchResults" },
  });
  assert.equal(
    h.group.hidden,
    false,
    "Search-result matching owns visibility on its pane",
  );
  h.group.hidden = true;
  h.doc.dispatchEvent({
    type: "paneshown",
    detail: { category: "paneSearchResults" },
  });
  assert.equal(h.group.hidden, true);
  h.pane.destroy();
});

test("pagehide before modern Search init removes registration and prevents late mounting", async () => {
  const h = await paneHarness({ modern: true });
  assert.equal(h.observers.size, 1);
  h.win.dispatchEvent({ type: "pagehide" });
  assert.equal(h.observers.size, 0);
  assert.ok([...h.win.listeners.values()].every((list) => !list.length));
  assert.ok([...h.doc.listeners.values()].every((list) => !list.length));
  h.notify(h.win, "search-pane-loaded");
  await h.pane.init();
  assert.equal(h.pane._initialized, false);
  assert.equal(h.doc.getElementById("zenMcpSearchGroup"), null);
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
