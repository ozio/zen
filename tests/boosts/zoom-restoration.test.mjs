import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL("../../src/zen/boosts/ZenBoostsManager.sys.mjs", import.meta.url),
  "utf8"
);
// Run the canonical manager and its private lifecycle methods. Only replace
// constructor I/O; these tests provide an isolated in-memory Boost registry.
const executable = source
  .replace(/^import .*;\n/gm, "")
  .replace(/^  constructor\(\) \{[^]*?^  \}/m, "  constructor() {}")
  .replace(
    "export const gZenBoostsManager = new nsZenBoostsManager();",
    "this.Manager = nsZenBoostsManager;"
  );

function uri(spec) {
  return {
    spec,
    asciiHost: spec.startsWith("http") ? new URL(spec).hostname : "",
    equals(other) {
      return this.spec === other?.spec;
    }
  };
}

function setup({ loading = true, current = "about:blank" } = {}) {
  const services = { appinfo: { inSafeMode: false } };
  const context = vm.createContext({
    Ci: {},
    XPCOMUtils: { declareLazy: () => ({}) },
    Services: services,
    crypto: { randomUUID: () => "synthetic-boost-id" }
  });
  vm.runInContext(executable, context);
  const manager = new context.Manager();
  manager.boostsEnabledPref = true;
  const boost = manager.createNewBoost("example.com");
  Object.assign(boost.boostEntry.boostData, {
    changeWasMade: true,
    sizeOverride: 1.1
  });
  const domain = manager.registeredDomains.get("example.com");
  domain.activeBoostId = boost.id;
  const calls = [];
  const browser = {
    zoom: 1,
    currentURI: uri(current),
    webProgress: { isLoadingDocument: loading },
    documentGlobal: {
      FullZoom: {
        setZoom(value, target) {
          calls.push([value, target]);
          target.zoom = value;
        }
      }
    }
  };
  const global = {
    documentURI: uri("https://example.com/"),
    browsingContext: { top: { embedderElement: browser } }
  };
  browser.browsingContext = { currentWindowGlobal: global };
  const native = () => manager.observe(global, "zen-boost-applied");
  const restored = () => {
    browser.currentURI = global.documentURI;
    browser.zoom = 1;
    manager.observe(browser, "browser-fullZoom:location-change");
  };
  return {
    manager, services, browser, global, boost, domain, calls, native, restored,
    Manager: context.Manager
  };
}

test("Boosts subscribes to Firefox's completed location zoom restoration", () => {
  assert.ok(setup().Manager.OBSERVED_TOPICS.includes("browser-fullZoom:location-change"));
});

test("new-document Boost zoom waits until Firefox has restored the target URL", () => {
  const h = setup();
  h.native();
  assert.deepEqual(h.calls, [], "Never persist the Boost zoom to about:blank");
  h.restored();
  assert.equal(h.browser.zoom, 1.1);
  assert.deepEqual(h.calls, [[1.1, h.browser]]);
});

test("same-URL reload also applies Boost size after the default zoom", () => {
  const h = setup({ current: "https://example.com/" });
  h.native();
  assert.deepEqual(h.calls, []);
  h.restored();
  assert.equal(h.browser.zoom, 1.1);
});

test("an old location notification cannot consume pending zoom for a new URL", () => {
  const h = setup();
  h.native();
  h.manager.observe(h.browser, "browser-fullZoom:location-change");
  assert.deepEqual(h.calls, []);
  h.restored();
  assert.equal(h.browser.zoom, 1.1);
});

test("later tab-switch notifications preserve manual zoom in the same document", () => {
  const h = setup();
  h.native();
  h.restored();
  h.browser.zoom = 1.3;
  h.manager.observe(h.browser, "browser-fullZoom:location-change");
  assert.equal(h.browser.zoom, 1.3);
  assert.equal(h.calls.length, 1);
});

test("live Boost edits still update the completed document immediately", () => {
  const h = setup();
  h.native();
  h.restored();
  h.boost.boostEntry.boostData.sizeOverride = 0.9;
  h.native();
  assert.equal(h.browser.zoom, 0.9);
});

test("a pending first load uses the latest active Boost size", () => {
  const h = setup();
  h.native();
  h.boost.boostEntry.boostData.sizeOverride = 1.5;
  h.native();
  assert.deepEqual(h.calls, []);
  h.restored();
  assert.equal(h.browser.zoom, 1.5);
});

test("navigation away discards pending zoom for the old document", () => {
  const h = setup();
  h.native();
  h.browser.browsingContext.currentWindowGlobal = {
    documentURI: uri("https://other.example/")
  };
  h.browser.currentURI = uri("https://other.example/");
  h.manager.observe(h.browser, "browser-fullZoom:location-change");
  h.manager.observe(h.global, "zen-boost-applied");
  assert.deepEqual(h.calls, []);
});

test("disabled, safe-mode and deactivated Boosts do not apply queued zoom", () => {
  for (const disable of [
    h => { h.manager.boostsEnabledPref = false; },
    h => { h.services.appinfo.inSafeMode = true; },
    h => { h.domain.activeBoostId = null; }
  ]) {
    const h = setup();
    h.native();
    disable(h);
    h.restored();
    assert.deepEqual(h.calls, []);
  }
});

test("activating a Boost on an already loaded document stays immediate", () => {
  const h = setup({ loading: false, current: "https://example.com/" });
  h.native();
  assert.equal(h.browser.zoom, 1.1);
  h.browser.zoom = 1.3;
  h.manager.observe(h.browser, "browser-fullZoom:location-change");
  assert.equal(h.browser.zoom, 1.3);
});
