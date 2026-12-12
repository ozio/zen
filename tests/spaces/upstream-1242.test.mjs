import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const managerSource = readFileSync(
  new URL("../../src/zen/spaces/ZenSpaceManager.mjs", import.meta.url),
  "utf8",
);
const swipeSource = readFileSync(
  new URL("../../src/zen/spaces/ZenSpacesSwipe.mjs", import.meta.url),
  "utf8",
);

function element(id = "") {
  const attributes = new Map();
  const values = new Map();
  return {
    id,
    attributes,
    style: new Proxy(
      {
        setProperty: (key, value) => values.set(key, String(value)),
        getPropertyValue: (key) => values.get(key) ?? "",
        removeProperty: (key) =>
          values.delete(key.replace(/-([a-z])/g, (_, c) => c.toUpperCase())),
      },
      {
        get: (target, key) => target[key] ?? values.get(key) ?? "",
        set: (_, key, value) => {
          values.set(key, String(value));
          return true;
        },
      },
    ),
    classList: { contains: () => false },
    setAttribute: (key, value) => attributes.set(key, String(value)),
    getAttribute: (key) => attributes.get(key) ?? null,
    hasAttribute: (key) => attributes.has(key),
    removeAttribute: (key) => attributes.delete(key),
    toggleAttribute(key, value) {
      if (value) {
        attributes.set(key, "");
      } else {
        attributes.delete(key);
      }
    },
    addEventListener() {},
    removeEventListener() {},
  };
}

function setup({
  active = 1,
  natural = false,
  rtl = false,
  libraryOpen = false,
  wrap = true,
} = {}) {
  const workspaces = Array.from({ length: 5 }, (_, i) => ({
    uuid: `space-${i}`,
    containerTabId: i,
  }));
  const strips = new Map(
    workspaces.map((space) => [space.uuid, element(space.uuid)]),
  );
  const essentials = workspaces.map((space) => {
    const node = element(`essentials-${space.containerTabId}`);
    node.setAttribute("container", space.containerTabId);
    return node;
  });
  const nodes = new Map([
    ["navigator-toolbox", element()],
    ["zen-browser-background", element()],
    ["zen-toolbar-background", element()],
  ]);
  const nav = nodes.get("navigator-toolbox");
  const frames = new Map();
  const animations = [];
  const crossfades = [];
  const failures = [];
  let nextFrame = 0;
  let boundsReads = 0;
  let current = workspaces[active];
  for (const id of ["zen-browser-background", "zen-toolbar-background"]) {
    const background = nodes.get(id);
    const grain = {};
    background.querySelector = () => grain;
    background.animate = grain.animate = (properties, options) => {
      let finish;
      const finished = new Promise((resolve) => {
        finish = resolve;
      });
      const animation = {
        finished,
        completed: false,
        completions: 0,
        complete() {
          this.completed = true;
          this.completions++;
          finish();
        },
        finish() {
          this.complete();
        },
      };
      animations.push(animation);
      crossfades.push({ properties, options });
      return animation;
    };
  }
  const library = {
    isLibraryOpen: libraryOpen,
    libraryOnRight: true,
    readySwipeOpenLibrary: () => current === workspaces.at(-1),
    swipeReset() {},
    startSwipe() {},
    stopSwipe() {},
    swipeAnimationEnd() {},
    swipeProgress() {},
  };
  const document = {
    documentElement: { matches: () => rtl },
    getElementById: (id) => nodes.get(id),
    querySelectorAll(selector) {
      if (selector === "zen-workspace") return [...strips.values()];
      if (selector === "zen-workspace[workspace-transition]") {
        return [...strips.values()].filter((node) =>
          node.hasAttribute("workspace-transition"),
        );
      }
      if (
        selector === "#zen-essentials .zen-workspace-tabs-section" ||
        selector === "#zen-essentials .zen-essentials-container"
      )
        return essentials;
      if (selector === "#navigator-toolbox") return [nav];
      return [];
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const window = {
    requestAnimationFrame(callback) {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelAnimationFrame(id) {
      frames.delete(id);
    },
    windowUtils: {
      getBoundsWithoutFlushing() {
        boundsReads++;
        return { width: 230 };
      },
    },
  };
  const tab = {};
  const browser = {
    selectedTab: tab,
    tabContainer: { observe() {}, _invalidateCachedTabs() {} },
    warmupTab() {},
  };
  const context = vm.createContext({
    ShadowRoot: { isInstance: (node) => node?.isShadowRoot === true },
    window,
    document,
    getComputedStyle() {
      throw new Error("Switching Spaces must not force a computed-style flush");
    },
    console: { error: (...args) => failures.push(args), log() {} },
    ChromeUtils: {
      defineLazyGetter(target, key, getter) {
        Object.defineProperty(target, key, { get: getter });
      },
      defineESModuleGetters(target) {
        target.ZenLibrary = library;
        target.ZenSpaceLock = { updateWindow() {}, isLocked: () => false };
      },
    },
    Services: {
      prefs: {
        getBoolPref: () => false,
        getIntPref: (key) => (key.endsWith("delta-multiplier") ? 100 : 2000),
      },
    },
    SimpleGestureEvent: { DIRECTION_LEFT: 1, DIRECTION_RIGHT: 2 },
    ZenSpaceAddSwipe: class {
      readySwipeAddSpace() {
        return false;
      }
      swipeReset() {}
    },
    setTimeout: () => 0,
    requestAnimationFrame: (callback) => window.requestAnimationFrame(callback),
    ctrlTab: { uninit() {}, readPref() {} },
    gBrowser: browser,
    gNavToolbox: nav,
    gZenFolders: { cancelPopupTimer() {} },
    gZenThemePicker: {
      getGradientForWorkspace: (space) => ({
        gradient: space.uuid,
        toolbarGradient: space.uuid,
        grain: space.containerTabId / 8,
        grainTexture: "tweed",
      }),
      setGrainLayer() {},
      updateNoise() {},
      onWorkspaceChange() {},
    },
    gZenUIManager: {
      tabsWrapper: element(),
      updateTabsToolbar() {},
      motion: {
        spring: {
          applyToOptions: ({ duration }) => ({ ease: (x) => x, duration }),
        },
        animate(target, properties) {
          let resolve;
          const promise = new Promise((done) => {
            resolve = done;
          });
          const animation = Object.assign(promise, {
            completed: false,
            completions: 0,
            complete() {
              animation.completed = true;
              animation.completions++;
              for (const node of Array.isArray(target) ? target : [target]) {
                for (const [key, values] of Object.entries(properties)) {
                  const value = Array.isArray(values) ? values.at(-1) : values;
                  if (key.startsWith("--")) node.style.setProperty(key, value);
                  else node.style[key] = value;
                }
              }
              resolve();
            },
          });
          animations.push(animation);
          return animation;
        },
      },
    },
  });
  // Run both complete canonical classes. Only DOM, platform and unrelated tab
  // selection boundaries are replaced; the public switch and gesture paths run.
  vm.runInContext(
    `{\n${managerSource.replace(/^import .*;$/gm, "")}\n}`,
    context,
  );
  const manager = context.window.gZenWorkspaces;
  context.gZenWorkspaces = manager;
  for (const [key, value] of Object.entries({
    workspaceEnabled: true,
    privateWindowOrDisabled: false,
    shouldAnimateEssentials: true,
    shouldWrapAroundNavigation: wrap,
    pinnedTabsContainer: {},
    activeScrollbox: {},
  })) {
    Object.defineProperty(manager, key, { value });
  }
  Object.defineProperty(manager, "activeWorkspace", {
    get: () => current.uuid,
    set: (uuid) => {
      current = workspaces.find((space) => space.uuid === uuid);
    },
  });
  manager.tabContainer = browser.tabContainer;
  manager.workspaceIcons = {};
  manager.naturalScroll = natural;
  manager.getWorkspaces = () => workspaces;
  manager.getActiveWorkspace = manager.getActiveWorkspaceFromCache = () =>
    current;
  manager.workspaceElement = (uuid) => strips.get(uuid);
  manager.getEssentialsSection = (id) => essentials[id];
  manager.makeSureEmptyTabIsFirst = () => {};
  manager.updateTabsContainers = () => {};
  manager._handleTabSelection = async () => tab;
  manager._invalidateBookmarkContainers = () => {};
  manager.updateWorkspacesChangeContextMenu = () => {};
  vm.runInContext(
    `{\n${swipeSource.replace(/^import .*;$/gm, "").replace("export class", "class")}\nwindow.swipe = new ZenSpacesSwipe();\n}`,
    context,
  );
  const swipe = window.swipe;
  manager._swipeManager = swipe;
  return {
    manager,
    swipe,
    workspaces,
    strips,
    essentials,
    nodes,
    animations,
    crossfades,
    failures,
    library,
    browser,
    get current() {
      return current;
    },
    boundsReads: () => boundsReads,
    event(type, delta = 0, direction = 2) {
      const event = {
        type,
        delta,
        direction,
        DIRECTION_LEFT: 1,
        DIRECTION_RIGHT: 2,
        allowedDirections: 0,
        target: { closest: () => false },
        preventDefault() {
          this.defaultPrevented = true;
        },
        stopPropagation() {},
      };
      swipe.handleEvent(event);
      return event;
    },
    paint() {
      const pending = [...frames.values()];
      frames.clear();
      pending.forEach((callback) => callback());
    },
  };
}

const settle = () => new Promise(setImmediate);

test("a released partial swipe crossfades gradients and grain from the painted inline opacity", async () => {
  const s = setup();
  s.event("MozSwipeGestureStart");
  s.event("MozSwipeGestureUpdate", 0.3);
  s.paint();
  const shown = Number(
    s.nodes
      .get("zen-browser-background")
      .style.getPropertyValue("--zen-background-opacity"),
  );
  assert.ok(shown > 0 && shown < 1);
  s.event("MozSwipeGesture", 0, 1);
  await settle();
  assert.equal(s.crossfades.length, 8);
  for (const offset of [0, 4]) {
    assert.equal(s.crossfades[offset].properties.opacity[0], 1 - shown);
    assert.equal(s.crossfades[offset + 1].properties.opacity[0], shown);
    assert.ok(
      s.crossfades[offset + 2].properties.opacity[0].endsWith(
        `* ${1 - shown})`,
      ),
    );
    assert.ok(
      s.crossfades[offset + 3].properties.opacity[0].endsWith(`* ${shown})`),
    );
  }
  s.manager.finishSwitchAnimations();
  s.event("MozSwipeGestureEnd");
  await settle();
  assert.deepEqual(s.failures, []);
});

test("a new drag retains its strip, essentials and grain crossfade when the old switch settles", async () => {
  const s = setup();
  const switching = s.manager.changeWorkspace(s.workspaces[2]);
  await settle();
  assert.equal(s.manager.isChangingWorkspace, true);
  assert.ok(s.animations.length > 0);
  assert.equal(
    s.crossfades.length,
    8,
    "Both gradient and grain pseudo-elements animate",
  );
  assert.ok(
    s.crossfades.every(({ options }) =>
      ["::before", "::after"].includes(options.pseudoElement),
    ),
  );
  assert.equal(s.event("MozSwipeGestureMayStart").defaultPrevented, true);
  s.event("MozSwipeGestureStart");
  assert.ok(
    s.animations.every((animation) => animation.completed),
    "A new gesture completes the previous switch animations immediately",
  );
  assert.ok(
    s.animations.every((animation) => animation.completions === 1),
    "A synchronous takeover completes each old animation only once",
  );
  s.event("MozSwipeGestureUpdate", 0.3);
  s.paint();
  const strip = s.strips.get("space-2");
  const stripTransform = strip.style.transform;
  const essentialTransform = s.essentials[2].style.transform;
  assert.notEqual(stripTransform, "translateX(0%)");
  assert.notEqual(essentialTransform, "");
  await switching;
  assert.equal(s.manager.isChangingWorkspace, false);
  assert.equal(
    strip.style.transform,
    stripTransform,
    "The previous switch cannot park the new drag",
  );
  assert.equal(
    s.essentials[2].style.transform,
    essentialTransform,
    "The previous switch cannot clear the new essential offset",
  );
  assert.ok(
    s.nodes.get("navigator-toolbox").hasAttribute("animating-background"),
    "The new Space grain/gradient crossfade still owns the background",
  );
  assert.equal(s.boundsReads(), 1);
  s.event("MozSwipeGestureEnd");
  assert.equal(strip.style.transform, "translateX(0%)");
  assert.ok(
    s.essentials.every((container) => container.style.transform === ""),
    "Cancelling the new gesture restores every essential offset",
  );
  assert.ok(
    !s.nodes.get("navigator-toolbox").hasAttribute("animating-background"),
  );
  assert.deepEqual(s.failures, []);
});

for (const natural of [false, true]) {
  for (const rtl of [false, true]) {
    test(`two rapid completed swipes switch twice (natural=${natural}, RTL=${rtl})`, async () => {
      const s = setup({ natural, rtl });
      const step = (natural ? -1 : 1) * (rtl ? -1 : 1);
      s.event("MozSwipeGestureStart");
      s.event("MozSwipeGestureUpdate", 0.2);
      s.event("MozSwipeGesture");
      s.event("MozSwipeGestureEnd");
      await settle();
      assert.equal(s.current, s.workspaces[(1 + step + 5) % 5]);
      assert.equal(s.manager.isChangingWorkspace, true);
      assert.equal(s.event("MozSwipeGestureMayStart").defaultPrevented, true);
      s.event("MozSwipeGestureStart");
      s.event("MozSwipeGestureUpdate", 0.3);
      s.event("MozSwipeGesture");
      s.event("MozSwipeGestureEnd");
      await settle();
      assert.equal(s.current, s.workspaces[(1 + 2 * step + 5) % 5]);
      s.manager.finishSwitchAnimations();
      await settle();
      assert.equal(s.manager.isChangingWorkspace, false);
      assert.ok(
        [...s.strips.values()].every(
          (strip) => !strip.hasAttribute("swipe-visible"),
        ),
      );
      assert.deepEqual(s.failures, []);
    });
  }
}

test("a Library-only gesture lets the previous switch clear its own background and essentials", async () => {
  const s = setup({ active: 3 });
  const switching = s.manager.changeWorkspace(s.workspaces[4]);
  await settle();
  s.event("MozSwipeGestureStart");
  s.event("MozSwipeGestureUpdate", -0.3);
  s.paint();
  await switching;
  assert.equal(s.swipe.isGestureActive, true);
  assert.ok(
    [...s.strips.values()].every(
      (strip) => !strip.hasAttribute("swipe-visible"),
    ),
  );
  assert.ok(
    !s.nodes.get("navigator-toolbox").hasAttribute("animating-background"),
  );
  assert.equal(s.essentials[4].style.transform, "");
  s.event("MozSwipeGestureEnd");
  assert.deepEqual(s.failures, []);
});

test("reversing an edge Space drag into Library restores the stationary Space visuals", () => {
  const s = setup({ active: 4 });
  s.event("MozSwipeGestureStart");
  s.event("MozSwipeGestureUpdate", 0.3);
  s.paint();
  assert.equal(s.swipe.isWorkspaceGestureActive, true);
  assert.notEqual(s.essentials[4].style.transform, "");
  assert.ok(
    s.nodes.get("navigator-toolbox").hasAttribute("animating-background"),
  );
  s.event("MozSwipeGestureUpdate", -1);
  s.paint();
  assert.equal(s.swipe.isWorkspaceGestureActive, false);
  assert.equal(s.strips.get("space-4").style.transform, "translateX(0%)");
  assert.ok(
    s.essentials.every((container) => container.style.transform === ""),
    "The Library handoff restores every essential offset",
  );
  assert.ok(
    !s.nodes.get("navigator-toolbox").hasAttribute("animating-background"),
  );
  for (const id of ["zen-browser-background", "zen-toolbar-background"]) {
    assert.equal(
      s.nodes.get(id).style.getPropertyValue("--zen-background-opacity"),
      "1",
      "The Library handoff restores the current gradient and grain opacity",
    );
  }
  s.event("MozSwipeGestureEnd");
  assert.equal(s.swipe.isGestureActive, false);
  assert.deepEqual(s.failures, []);
});

test("an old switch awaiting selection cannot start animating over a newer drag", async () => {
  const s = setup();
  let select;
  const selected = {};
  s.manager._handleTabSelection = () =>
    new Promise((resolve) => {
      select = resolve;
    });
  const switching = s.manager.changeWorkspace(s.workspaces[2]);
  await settle();
  assert.equal(s.animations.length, 0);
  s.event("MozSwipeGestureStart");
  s.event("MozSwipeGestureUpdate", 0.3);
  s.paint();
  const transform = s.strips.get("space-2").style.transform;
  select(selected);
  await settle();
  assert.equal(
    s.animations.length,
    0,
    "A pending old switch cannot take back the new drag",
  );
  await switching;
  assert.equal(s.strips.get("space-2").style.transform, transform);
  assert.equal(
    s.browser.selectedTab,
    selected,
    "The destination tab still becomes selected",
  );
  s.event("MozSwipeGestureEnd");
  assert.equal(s.strips.get("space-2").style.transform, "translateX(0%)");
  assert.deepEqual(s.failures, []);
});

test("a deferred edge drag completes animations registered after gesture start", async () => {
  const s = setup({ active: 3 });
  let select;
  s.manager._handleTabSelection = () =>
    new Promise((resolve) => {
      select = resolve;
    });
  const switching = s.manager.changeWorkspace(s.workspaces[4]);
  await settle();
  s.event("MozSwipeGestureStart");
  assert.equal(s.swipe.isWorkspaceGestureActive, false);
  select(s.browser.selectedTab);
  await settle();
  assert.ok(s.animations.length > 0);
  assert.ok(s.animations.some((animation) => !animation.completed));
  s.event("MozSwipeGestureUpdate", 0.3);
  s.paint();
  assert.ok(
    s.animations.every((animation) => animation.completed),
    "Preparing the edge Space strip completes newly registered old animations",
  );
  const transform = s.strips.get("space-4").style.transform;
  await switching;
  assert.equal(s.strips.get("space-4").style.transform, transform);
  s.event("MozSwipeGestureEnd");
  assert.deepEqual(s.failures, []);
});

test("a completed clamped swipe still animates the current Space back into place", async () => {
  const s = setup({ active: 4, wrap: false });
  s.library.readySwipeOpenLibrary = () => false;
  s.event("MozSwipeGestureStart");
  s.event("MozSwipeGestureUpdate", 0.3);
  s.event("MozSwipeGesture");
  await settle();
  assert.equal(s.current, s.workspaces[4]);
  assert.ok(
    s.animations.length > 0,
    "A released gesture still gets its settling animation",
  );
  s.event("MozSwipeGestureEnd");
  s.manager.finishSwitchAnimations();
  await settle();
  assert.equal(s.strips.get("space-4").style.transform, "translateX(0%)");
  assert.equal(s.manager.isChangingWorkspace, false);
  assert.deepEqual(s.failures, []);
});

test("cancelling a drag restores visuals while an old switch awaits its listeners", async () => {
  const s = setup();
  let notify;
  s.manager.addChangeListeners(
    () =>
      new Promise((resolve) => {
        notify = resolve;
      }),
    { once: true },
  );
  const switching = s.manager.changeWorkspace(s.workspaces[2]);
  await settle();
  s.manager.finishSwitchAnimations();
  await settle();
  assert.equal(s.manager.isChangingWorkspace, true);
  assert.equal(s.manager._animatingChange, false);
  s.event("MozSwipeGestureStart");
  s.event("MozSwipeGestureUpdate", 0.3);
  s.paint();
  assert.notEqual(s.strips.get("space-2").style.transform, "translateX(0%)");
  s.event("MozSwipeGestureEnd");
  assert.equal(
    s.strips.get("space-2").style.transform,
    "translateX(0%)",
    "Pending switch listeners cannot prevent cancelling a new drag",
  );
  assert.ok(
    s.essentials.every((container) => container.style.transform === ""),
  );
  assert.ok(
    !s.nodes.get("navigator-toolbox").hasAttribute("animating-background"),
  );
  notify();
  await switching;
  assert.deepEqual(s.failures, []);
});
