// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as policy from "../../src/zen/space-routing/ZenSpaceRoutingPolicy.sys.mjs";

const modules = {};
let classify = async () => ({ reason: "disabled", spaceId: null });
let windows = [];
let latest;
globalThis.ChromeUtils = {
  defineESModuleGetters(target, entries) {
    for (const name of Object.keys(entries)) {
      Object.defineProperty(target, name, { get: () => modules[name] });
    }
  },
};
globalThis.PathUtils = {
  profileDir: "/synthetic",
  join: (...parts) => parts.join("/"),
};
globalThis.Services = { wm: { getMostRecentWindow: () => latest } };
class ExternalStartupOptions {
  hasKey(name) {
    return name === "fromExternal";
  }
  getPropertyAsBool() {
    return true;
  }
}
globalThis.Ci = { nsIPropertyBag2: ExternalStartupOptions };
modules.PrivateBrowsingUtils = { isWindowPrivate: (win) => !!win.private };
modules.BrowserWindowTracker = {
  getOrderedWindows: () => windows.filter((win) => !win.private),
};
modules.gZenSpaceRoutingAI = { classify: (...args) => classify(...args) };
modules.ZenLittleWindow = {};
globalThis.routingPolicy = policy;
const asModule = (text) =>
  `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
const jsonFileModule = asModule(`export class JSONFile {
  constructor({dataPostProcessor}) { this.data = dataPostProcessor({}); }
  async load() { this.dataReady = true; }
  saveSoon() {}
}`);
const policyModule = asModule(
  "export const { fallbackSpace, matchURLMask } = globalThis.routingPolicy;",
);
const source = (
  await readFile(
    new URL(
      "../../src/zen/space-routing/ZenSpaceRoutingManager.sys.mjs",
      import.meta.url,
    ),
    "utf8",
  )
)
  .replace("resource://gre/modules/JSONFile.sys.mjs", jsonFileModule)
  .replace("resource://gre/modules/Timer.sys.mjs", "node:timers")
  .replace(
    "resource:///modules/zen/spacerouting/ZenSpaceRoutingPolicy.sys.mjs",
    policyModule,
  );
const { nsZenSpaceRoutingManager: Manager } = await import(
  asModule(source + "\nexport { nsZenSpaceRoutingManager };")
);

function setup() {
  modules.ZenLittleWindow = {};
  const manager = new Manager();
  const win = new EventTarget();
  win.closed = false;
  win.toolbar = { visible: true };
  win.gZenStartup = { isReady: true };
  const spaces = [
    { uuid: "first", name: "Common", containerTabId: 0 },
    { uuid: "work", name: "Work", containerTabId: 4 },
  ];
  win.gZenWorkspaces = {
    workspaceEnabled: true,
    activeWorkspace: "first",
    getWorkspaces: () => spaces,
    getWorkspaceFromId: (id) => spaces.find((space) => space.uuid === id),
    resolveWorkspaceFromCLIString: (value) =>
      spaces.find(
        (space) =>
          space.uuid === value ||
          space.name.toLowerCase() === value.toLowerCase(),
      ) ?? null,
    lastSelectedWorkspaceTabs: {},
    moveTabToWorkspace() {},
    async changeWorkspace() {},
  };
  classify = async () => ({ reason: "disabled", spaceId: null });
  windows = [win];
  latest = win;
  return { manager, win, spaces };
}
function rule(manager, reference, openIn) {
  const route = manager.createNewRoute();
  Object.assign(route, { reference, openIn });
  manager.updateRoute(route);
  return route;
}

test("Little Window fallback preserves the principal and yields to a Space decision", async () => {
  const { manager, win } = setup();
  await manager.ready;
  assert.equal(manager.getDefaultExternalRoute(), "first-space");
  const uri = { spec: "https://example.com/linked" };
  const principal = {};
  const little = [];
  const regular = [];
  modules.ZenLittleWindow = {
    open: (options) => (little.push(options), {}),
  };
  manager.setDefaultExternalRoute("little-window");
  const options = { allowLittleWindow: true, triggeringPrincipal: principal };
  const openRegular = (target, routed) => {
    assert.equal(target, win);
    assert.ok(routed);
    regular.push(
      manager.onBeforeAddTab(uri.spec, { fromExternal: true }, win).targetRoute,
    );
  };
  await manager.openExternalURI(uri, win, openRegular, undefined, options);
  assert.deepEqual(little, [
    {
      openerWindow: win,
      url: uri.spec,
      triggeringPrincipal: principal,
      fromAnotherApplication: true,
    },
  ]);
  assert.deepEqual(regular, []);

  classify = async () => ({ reason: "jev", spaceId: "work" });
  await manager.openExternalURI(uri, win, openRegular, undefined, options);
  classify = () => assert.fail("Explicit Space must take precedence");
  await manager.openExternalURI(uri, win, openRegular, "Work", options);
  rule(manager, "example.com", "work");
  await manager.openExternalURI(uri, win, openRegular, undefined, options);
  assert.deepEqual(regular, ["work", "work", "work"]);
  assert.equal(little.length, 1);
});

test("Background opens and Little Window refusal fall back to a regular Space once", async () => {
  const { manager, win } = setup();
  await manager.ready;
  let little = 0;
  const regular = [];
  modules.ZenLittleWindow = { open: () => (++little, null) };
  manager.setDefaultExternalRoute("little-window");
  const uri = { spec: "https://example.com/background" };
  const openRegular = () =>
    regular.push(
      manager.onBeforeAddTab(uri.spec, { fromExternal: true }, win).targetRoute,
    );
  await manager.openExternalURI(uri, win, openRegular);
  assert.equal(little, 0);
  await manager.openExternalURI(uri, win, openRegular, undefined, {
    allowLittleWindow: true,
  });
  assert.equal(little, 1);
  assert.deepEqual(regular, ["first", "first"]);
});

test("first match including explicit most-recent is final and never invokes Jev", async () => {
  const { manager, win } = setup();
  await manager.ready;
  win.gZenWorkspaces.activeWorkspace = "work";
  rule(manager, "github.com", "most-recent-space");
  rule(manager, "github.com", "first");
  classify = () => assert.fail("rules must bypass AI");
  assert.equal(
    (await manager.resolveExternalURI("https://github.com/Onigo/x", win))
      .spaceId,
    "work",
  );
});

test("rule ordering is stable, bounded and changes the winner", async () => {
  const { manager } = setup();
  await manager.ready;
  const a = rule(manager, "github", "first"),
    b = rule(manager, "github", "work");
  assert.equal(manager.routeUri("https://github.com", {}), "first");
  assert.equal(manager.moveRoute(b.id, -1), true);
  assert.equal(manager.routeUri("https://github.com", {}), "work");
  assert.equal(manager.moveRoute(b.id, -1), false);
  assert.equal(manager.moveRoute(a.id, 2), false);
  assert.equal(manager.moveRoute("missing", 1), false);
});

test("AI failures and deleted explicit destinations use the configured fallback", async () => {
  const { manager, win } = setup();
  await manager.ready;
  manager.setDefaultExternalRoute("work");
  for (const reason of [
    "disabled",
    "timeout",
    "invalid-key",
    "uncertain",
    "busy",
  ]) {
    classify = async () => ({ reason, spaceId: null });
    const result = await manager.resolveExternalURI("https://example.com", win);
    assert.equal(result.spaceId, "work");
    assert.equal(result.reason, reason);
  }
  rule(manager, "example.com", "deleted");
  assert.equal(
    (await manager.resolveExternalURI("https://example.com", win)).spaceId,
    "work",
  );
});

test("private windows and disabled Spaces never invoke Jev", async () => {
  const { manager, win } = setup();
  await manager.ready;
  classify = () => assert.fail("private request");
  win.private = true;
  assert.equal(
    (await manager.resolveExternalURI("https://example.com", win)).reason,
    "excluded-window",
  );
  win.private = false;
  win.gZenWorkspaces.workspaceEnabled = false;
  assert.equal(
    (await manager.resolveExternalURI("https://example.com", win)).spaceId,
    null,
  );
});

test("a removed or renamed space invalidates an in-flight decision", async () => {
  for (const mutation of [
    (spaces) => spaces.pop(),
    (spaces) => {
      spaces[1].name = "Renamed";
    },
    (spaces) => spaces.reverse(),
  ]) {
    const { manager, win, spaces } = setup();
    await manager.ready;
    let release;
    classify = () =>
      new Promise((resolve) => {
        release = resolve;
      });
    const result = manager.resolveExternalURI("https://example.com", win);
    await Promise.resolve();
    mutation(spaces);
    release({ reason: "jev", spaceId: "work" });
    const actual = await result;
    assert.equal(actual.reason, "settings-changed");
    assert.equal(actual.spaceId, spaces[0].uuid);
  }
});

test("rule edits invalidate an in-flight classification", async () => {
  const { manager, win } = setup();
  await manager.ready;
  let release;
  classify = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const result = manager.resolveExternalURI("https://example.com", win);
  await Promise.resolve();
  rule(manager, "github", "work");
  release({ reason: "jev", spaceId: "work" });
  assert.equal((await result).reason, "settings-changed");
});

test("the same resolved destination supplies the initial tab container and is not recomputed", async () => {
  const { manager, win } = setup();
  await manager.ready;
  classify = async () => ({ reason: "jev", spaceId: "work" });
  let count = 0;
  const uri = { spec: "https://example.com/?original=preserved#fragment" };
  await manager.openExternalURI(uri, win, (target, routed) => {
    count++;
    assert.equal(target, win);
    assert.equal(routed, true);
    const decision = manager.onBeforeAddTab(
      uri.spec,
      { fromExternal: true },
      win,
    );
    assert.equal(decision.targetRoute, "work");
    assert.equal(decision.userContextId, 4);
  });
  assert.equal(count, 1);
  assert.equal(
    manager.onBeforeAddTab(uri.spec, { fromExternal: true }, win).targetRoute,
    "first",
  );
});

test("opening failures are never retried after an unknown native outcome", async () => {
  const { manager, win } = setup();
  await manager.ready;
  let count = 0;
  await manager.openExternalURI({ spec: "https://example.com" }, win, () => {
    count++;
    throw Error("after open");
  });
  assert.equal(count, 1);
});

test("explicit --space name or UUID wins over rules and Jev with the matching container", async () => {
  for (const destination of ["WORK", "work"]) {
    const { manager, win } = setup();
    await manager.ready;
    rule(manager, "example.com", "first");
    classify = () => assert.fail("explicit destination must bypass Jev");
    let calls = 0;
    await manager.openExternalURI(
      { spec: "https://example.com" },
      win,
      (target, routed) => {
        calls++;
        assert.equal(routed, true);
        const before = manager.onBeforeAddTab(
          "https://example.com",
          { fromExternal: true },
          target,
        );
        assert.equal(before.targetRoute, "work");
        assert.equal(before.userContextId, 4);
      },
      destination,
    );
    assert.equal(calls, 1);
  }
});

test("cold --space resolution waits for restored Spaces and unknown names retain routing", async () => {
  for (const destination of ["Work", "missing"]) {
    const { manager, win } = setup();
    await manager.ready;
    win.gZenStartup.isReady = false;
    win.gZenWorkspaces.resolveWorkspaceFromCLIString = (value) => {
      assert.ok(win.gZenStartup.isReady, "resolve only after startup");
      return value === "Work" ? { uuid: "work" } : null;
    };
    let calls = 0;
    const pending = manager.openExternalURI(
      { spec: "https://example.com" },
      win,
      (target) => {
        calls++;
        const before = manager.onBeforeAddTab(
          "https://example.com",
          { fromExternal: true },
          target,
        );
        assert.equal(
          before.targetRoute,
          destination === "Work" ? "work" : "first",
        );
      },
      destination,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(calls, 0);
    win.gZenStartup.isReady = true;
    await pending;
    assert.equal(calls, 1);
  }
});

test("native startup maps first-Space fallback and keeps an explicit CLI destination", async () => {
  const { manager, win } = setup();
  await manager.ready;
  win.arguments = [null, new ExternalStartupOptions()];
  win.gBrowserInit = { uriToLoadPromise: "https://example.com" };
  const moved = [];
  win.gZenWorkspaces.moveTabToWorkspace = (_, id) => moved.push(id);
  const tab = { parentNode: {} };
  assert.equal(manager.getStartupUserContextId(win), 0);
  await manager.routeStartupTab(tab, win);
  assert.deepEqual(moved, ["first"]);
  rule(manager, "example.com", "first");
  await manager.routeStartupTab(tab, win, "work");
  assert.deepEqual(moved, ["first", "work"]);
});

test("independent external opens of an identical URL do not overwrite one another", async () => {
  const { manager, win } = setup();
  await manager.ready;
  const releases = [];
  classify = () => new Promise((resolve) => releases.push(resolve));
  const decisions = [];
  const open = () =>
    manager.openExternalURI({ spec: "https://example.com" }, win, (target) => {
      decisions.push(
        manager.onBeforeAddTab(
          "https://example.com",
          { fromExternal: true },
          target,
        ).targetRoute,
      );
    });
  const a = open(),
    b = open();
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
  releases[1]({ reason: "jev", spaceId: "work" });
  releases[0]({ reason: "uncertain", spaceId: null });
  await Promise.all([a, b]);
  assert.deepEqual(decisions, ["work", "first"]);
});

test("waits for cold startup and cancels when the source window closes", async () => {
  const { manager, win } = setup();
  await manager.ready;
  win.gZenStartup.isReady = false;
  let calls = 0;
  const pending = manager.openExternalURI(
    { spec: "https://example.com" },
    Promise.resolve(win),
    () => calls++,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 0);
  win.gZenStartup.isReady = true;
  await pending;
  assert.equal(calls, 1);
  let release;
  classify = () =>
    new Promise((resolve) => {
      release = resolve;
    });
  const cancelled = manager.openExternalURI(
    { spec: "https://example.com" },
    win,
    () => calls++,
  );
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
  }
  win.closed = true;
  release({ reason: "jev", spaceId: "work" });
  await cancelled;
  assert.equal(calls, 1);
});

test("replacing the early blank document does not bypass cold startup readiness", async () => {
  const { manager, win } = setup();
  await manager.ready;
  win.gZenStartup.isReady = false;
  let calls = 0;
  const pending = manager.openExternalURI(
    { spec: "https://example.com" },
    win,
    () => calls++,
  );
  await new Promise((resolve) => setTimeout(resolve, 30));
  // Firefox replaces its early blank chrome document before browser.xhtml is
  // ready. That unload is not a closed browser window.
  win.dispatchEvent(new Event("unload"));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(calls, 0, "The native open must still wait for browser startup");
  win.gZenStartup.isReady = true;
  await pending;
  assert.equal(calls, 1);
});

test("prefers a normal window already displaying the resolved Space", async () => {
  const { manager, win } = setup();
  await manager.ready;
  const other = {
    closed: false,
    toolbar: { visible: true },
    gZenStartup: { isReady: true },
    gZenWorkspaces: { workspaceEnabled: true, activeWorkspace: "work" },
  };
  windows.push(other);
  assert.equal(
    manager.getWindowForExternalUri(
      { spec: "https://example.com" },
      win,
      "work",
    ),
    other,
  );
  other.private = true;
  assert.equal(
    manager.getWindowForExternalUri(
      { spec: "https://example.com" },
      win,
      "work",
    ),
    win,
  );
});

test("an explicit LittleZen rule wins before Jev without an enabled getter", async () => {
  const { manager, win } = setup();
  await manager.ready;
  rule(manager, "example.com", "little-window");
  rule(manager, "example.com", "work");
  classify = () => assert.fail("The first matching LittleZen rule is final");
  const calls = [];
  const principal = {};
  modules.ZenLittleWindow = { open: (options) => (calls.push(options), {}) };
  const uri = { spec: "https://example.com/little" };
  await manager.openExternalURI(
    uri,
    win,
    () => assert.fail("No regular tab"),
    undefined,
    {
      allowLittleWindow: true,
      triggeringPrincipal: principal,
    },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].triggeringPrincipal, principal);
  assert.equal(calls[0].openerWindow, win);
  assert.equal(calls[0].url, uri.spec);
  assert.equal(
    manager.getDefaultExternalRoute(),
    "first-space",
    "A rule does not change the fallback",
  );
});

test("a background LittleZen route falls back before loading and never switches Space", async () => {
  const { manager, win } = setup();
  await manager.ready;
  win.gZenWorkspaces.activeWorkspace = "work";
  win.gZenWorkspaces.changeWorkspace = () =>
    assert.fail("Background must not switch Spaces");
  modules.ZenLittleWindow = {
    open: () => assert.fail("Background must not open a window"),
  };
  classify = () => assert.fail("Manual route bypasses Jev");
  rule(manager, "example.com", "little-window");
  const uri = { spec: "https://example.com/background" };
  const moved = [];
  win.gZenWorkspaces.moveTabToWorkspace = (_, id) => moved.push(id);
  await manager.openExternalURI(uri, win, (target) => {
    const before = manager.onBeforeAddTab(
      uri.spec,
      { fromExternal: true },
      target,
    );
    assert.equal(before.targetRoute, "first");
    assert.equal(
      before.userContextId,
      0,
      "The first load has the fallback container",
    );
    manager.onAfterAddTab(
      uri.spec,
      { parentNode: {} },
      { fromExternal: true, inBackground: true },
      target,
      before,
    );
  });
  assert.deepEqual(moved, ["first"]);
});

test("LittleZen throws after opening are not retried in a regular window", async () => {
  const { manager, win } = setup();
  await manager.ready;
  manager.setDefaultExternalRoute("little-window");
  let attempts = 0;
  modules.ZenLittleWindow = {
    open() {
      attempts++;
      throw Error("Unknown native outcome");
    },
  };
  await manager.openExternalURI(
    { spec: "https://example.com" },
    win,
    () => assert.fail("The unknown outcome must not open twice"),
    undefined,
    { allowLittleWindow: true },
  );
  assert.equal(attempts, 1);
});

test("inactive-desktop opener lookup only applies to explicit LittleZen routes and excludes private windows", async () => {
  const { manager, win } = setup();
  await manager.ready;
  const uri = { spec: "https://example.com" };
  let lookups = 0;
  modules.BrowserWindowTracker.getTopWindow = (options) => {
    lookups++;
    assert.deepEqual(options, {
      private: false,
      allowFromInactiveWorkspace: true,
    });
    return win;
  };
  assert.equal(manager.getOpenerOnAnotherDesktop(uri), null);
  assert.equal(lookups, 0);
  rule(manager, "example.com", "little-window");
  assert.equal(manager.getOpenerOnAnotherDesktop(uri), win);
  win.private = true;
  assert.equal(manager.getOpenerOnAnotherDesktop(uri), null);
});
