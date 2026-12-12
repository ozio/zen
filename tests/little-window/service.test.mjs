import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL(
    "../../src/zen/little-window/ZenLittleWindow.sys.mjs",
    import.meta.url,
  ),
  "utf8",
)
  .replace(/^import \{ AppConstants \} from "[^"]+";/m, "")
  .replace("export const ZenLittleWindow", "const ZenLittleWindow");

function setup({ preferUnsynced = false } = {}) {
  const calls = [];
  const modules = {
    BrowserWindowTracker: {
      openWindow(options) {
        calls.push(["open", options]);
        return {};
      },
    },
    PictureInPicture: {
      getWorkingScreen: () => ({
        defaultCSSScaleFactor: 2,
        contentsScaleFactor: 2,
      }),
      getAvailScreenSize: () => [0, 0, 1920, 1080],
    },
    TabStateFlusher: {
      async flushWindow(win) {
        calls.push(["flush", win]);
      },
    },
    ZenWindowSync: { firstSyncedWindow: null },
  };
  const Services = {
    xulStore: { getValue: () => "" },
    focus: { activeWindow: {} },
    prefs: { getBoolPref: () => preferUnsynced },
    scriptSecurityManager: { getSystemPrincipal: () => "system" },
    zen: {
      getPointerPosition: () => false,
      keepWindowsBehindPreviousApplication: () => calls.push(["keepBehind"]),
    },
  };
  const context = vm.createContext({
    AppConstants: {
      BROWSER_CHROME_URL: "chrome://browser/content/browser.xhtml",
    },
    Services,
    ChromeUtils: {
      defineESModuleGetters: (lazy, entries) => {
        for (const name of Object.keys(entries))
          Object.defineProperty(lazy, name, { get: () => modules[name] });
      },
    },
    Ci: {},
    Cc: new Proxy(
      {},
      {
        get: (_, name) => ({
          createInstance() {
            if (name === "@mozilla.org/array;1") {
              return {
                values: [],
                appendElement(value) {
                  this.values.push(value);
                },
              };
            }
            return {
              setPropertyAsBool(key, value) {
                this[key] = value;
              },
            };
          },
        }),
      },
    ),
  });
  vm.runInContext(source + "\nglobalThis.service = ZenLittleWindow;", context);
  return { service: context.service, modules, Services, calls };
}

test("external LittleZen preserves its principal/container and marks native external startup", () => {
  const { service, calls } = setup();
  const principal = {};
  const openerWindow = {
    screen: { availLeft: 0, availTop: 0, availWidth: 1920, availHeight: 1080 },
  };
  const win = service.open({
    openerWindow,
    url: "https://example.com",
    userContextId: 7,
    triggeringPrincipal: principal,
    fromAnotherApplication: true,
  });
  assert.equal(
    service.enabled,
    undefined,
    "Upstream LittleZen no longer has an enable flag",
  );
  const options = calls[0][1];
  assert.equal(options.args.values[5].data, 7);
  assert.equal(options.args.values[8], principal);
  assert.equal(options.args.values[1]["zen-little-window"], true);
  assert.equal(win._zenStartupUnsyncedUserContextId, 7);
  assert.equal(win._zenStartupSyncFlag, "unsynced");
  assert.equal(win._zenReturnsToPreviousApplication, true);
  assert.equal(options.args.values[1].fromExternal, true);
  assert.equal(
    calls.length,
    1,
    "External startup no longer creates a stand-in window",
  );
});

test("pointer positioning is clamped to the display and converted into the opener's CSS pixels", () => {
  const { service, calls, Services } = setup();
  Services.zen.getPointerPosition = (x, y) => {
    x.value = 1900;
    y.value = 1060;
    return true;
  };
  service.open({
    url: "https://example.com",
    openerWindow: { devicePixelRatio: 2, desktopToDeviceScale: 1 },
  });
  assert.equal(calls[0][1].features, "width=1200,height=800,left=360,top=140");
});

for (const preferUnsynced of [false, true]) {
  test(`a regular destination really requests a synced window when prefer-unsynced=${preferUnsynced}`, async () => {
    const { service, calls, modules } = setup({ preferUnsynced });
    const target = { gZenStartup: { promiseInitialized: Promise.resolve() } };
    modules.BrowserWindowTracker.promiseOpenWindow = (options) => {
      calls.push(options);
      return Promise.resolve(target);
    };
    assert.equal(await service.promiseRegularWindow(), target);
    assert.equal(calls[0].zenSyncedWindow, !preferUnsynced);
  });
}

for (const closeDuringFlush of [false, true]) {
  test(`Little Zen waits for its session before adopting tabs (closed=${closeDuringFlush})`, async () => {
    const { service, modules } = setup();
    const tab = { isConnected: true, hasAttribute: () => false };
    const events = [];
    const little = {
      document: { documentElement: { hasAttribute: () => true } },
      gBrowser: { selectedTab: tab, tabs: [tab] },
      close: () => events.push("close"),
    };
    const target = {
      gZenWorkspaces: {
        activeWorkspace: "work",
        getWorkspaceFromId: () => ({ uuid: "work" }),
      },
      gBrowser: {
        adoptTab(original) {
          assert.equal(original, tab);
          events.push("adopt");
          return {};
        },
      },
      focus: () => events.push("focus"),
    };
    modules.ZenWindowSync.firstSyncedWindow = target;
    const pending = Promise.withResolvers();
    modules.TabStateFlusher.flushWindow = (win) => {
      assert.equal(win, little);
      events.push("flush");
      return pending.promise;
    };
    const move = service.openInSpace(little);
    await Promise.resolve();
    assert.deepEqual(events, ["flush"]);
    little.closed = closeDuringFlush;
    pending.resolve();
    assert.equal(await move, closeDuringFlush ? null : target);
    assert.deepEqual(
      events,
      closeDuringFlush ? ["flush"] : ["flush", "adopt", "focus", "close"],
    );
  });
}

test("a failed tab adoption preserves the LittleZen window and never closes its remaining tabs", async () => {
  const { service, modules } = setup();
  const tab = { isConnected: true, hasAttribute: () => false };
  const calls = [];
  const target = {
    gZenWorkspaces: {
      activeWorkspace: "work",
      getWorkspaceFromId: () => ({ uuid: "work" }),
    },
    gBrowser: {
      adoptTab(original, options) {
        assert.equal(original, tab);
        assert.equal(options.closeWindowWithLastTab, false);
        return null;
      },
    },
    focus: () => assert.fail("Failed adoption must not select the destination"),
  };
  modules.ZenWindowSync.firstSyncedWindow = target;
  const little = {
    document: {
      documentElement: { hasAttribute: (name) => name === "zen-little-window" },
    },
    gBrowser: { selectedTab: tab, tabs: [tab] },
    focus: () => calls.push("focus source"),
    close: () => assert.fail("No closing a window after adoption failure"),
  };
  assert.equal(await service.openInSpace(little), null);
  assert.deepEqual(calls, ["focus source"]);
});

for (const userContextId of [7, 8]) {
  test(`successful LittleZen adoption preserves Space-container identity for container ${userContextId}`, async () => {
    const { service, modules } = setup();
    const tab = { isConnected: true, hasAttribute: () => false };
    const attributes = new Map();
    const adopted = {
      userContextId,
      setAttribute: (name, value) => attributes.set(name, value),
    };
    const calls = [];
    const target = {
      gZenWorkspaces: {
        activeWorkspace: "work",
        getWorkspaceFromId: () => ({ uuid: "work", containerTabId: 7 }),
      },
      gBrowser: {
        adoptTab(original, options) {
          assert.equal(original, tab);
          assert.equal(options.closeWindowWithLastTab, false);
          assert.equal(options.spaceId, "work");
          return adopted;
        },
      },
      focus: () => calls.push("target"),
    };
    modules.ZenWindowSync.firstSyncedWindow = target;
    const little = {
      document: {
        documentElement: {
          hasAttribute: (name) => name === "zen-little-window",
        },
      },
      gBrowser: { selectedTab: tab, tabs: [tab] },
      close: () => calls.push("close source"),
    };
    assert.equal(await service.openInSpace(little), target);
    assert.equal(
      attributes.has("zenDefaultUserContextId"),
      userContextId === 7,
    );
    assert.deepEqual(calls, ["target", "close source"]);
    assert.equal(little._zenReturnsToPreviousApplication, false);
  });
}
