import assert from "node:assert/strict";
import test from "node:test";
import {
  cornerPiPRect,
  fitPiPRect,
  ZenPiPGestureMotion,
} from "../../src/toolkit/modules/ZenPiPGestureMotion.sys.mjs";
import { ZenPiPTrackpad } from "../../src/toolkit/modules/ZenPiPTrackpad.sys.mjs";

const bounds = { x: 0, y: 25, width: 1400, height: 900 };
const screen = { x: 0, y: 0, width: 1400, height: 950 };
const initial = { x: 400, y: 300, width: 320, height: 180 };
const center = { x: 560, y: 390 };
const close = (actual, expected, tolerance = 1e-6) =>
  assert.ok(
    Math.abs(actual - expected) <= tolerance,
    `${actual} != ${expected}`,
  );
const contained = (rect, area = bounds) => {
  assert.ok(rect.x >= area.x - 1e-6);
  assert.ok(rect.y >= area.y - 1e-6);
  assert.ok(rect.x + rect.width <= area.x + area.width + 1e-6);
  assert.ok(rect.y + rect.height <= area.y + area.height + 1e-6);
};

function clock() {
  let now = 0;
  let next = 0;
  const frames = new Map();
  const cancelled = [];
  return {
    cancelled,
    now: () => now,
    requestFrame(callback) {
      frames.set(++next, callback);
      return next;
    },
    cancelFrame(id) {
      cancelled.push(frames.get(id));
      frames.delete(id);
    },
    tick(ms = 16) {
      now += ms;
      const queued = [...frames.values()];
      frames.clear();
      for (const callback of queued) {
        callback(now);
      }
    },
    settle() {
      for (let i = 0; i < 200 && frames.size; i++) {
        this.tick();
      }
      assert.equal(frames.size, 0);
    },
  };
}

function harness({
  rect = initial,
  workArea = bounds,
  display = screen,
  reduce = false,
} = {}) {
  const time = clock();
  const cursorTargets = [];
  let feedback = 0;
  const motion = new ZenPiPGestureMotion({
    ...time,
    readRect: () => rect,
    readBounds: () => workArea,
    readScreen: () => display,
    writeRect: (next) => {
      rect = next;
    },
    reduceMotion: () => reduce,
    onCursorTarget: (target) => cursorTargets.push(target),
    onPinchLimit: () => feedback++,
  });
  return {
    ...time,
    motion,
    cursorTargets,
    get rect() {
      return rect;
    },
    get feedback() {
      return feedback;
    },
  };
}

test("the full available display caps size and preserves portrait aspect on a negative-origin monitor", () => {
  const area = { x: -1600, y: -120, width: 1600, height: 860 };
  const rect = fitPiPRect(
    { x: -800, y: 100, width: 180, height: 320 },
    area,
    100,
  );
  close(rect.width / rect.height, 180 / 320);
  close(rect.height, 860);
  contained(rect, area);
  close(fitPiPRect(rect, area, 0.0001).width, 160);
  const small = { x: -20, y: -40, width: 80, height: 50 };
  contained(fitPiPRect(initial, small), small);
  assert.throws(() => fitPiPRect(initial, { ...area, width: 0 }), RangeError);
});

test("pinch keeps the original pointer anchor and reverses fractional magnification", () => {
  const h = harness();
  h.motion.begin("pinch", { x: 480, y: 435 });
  h.motion.pinch(1.5);
  close(h.rect.x + h.rect.width * 0.25, 480);
  close(h.rect.y + h.rect.height * 0.75, 435);
  h.motion.pinch(1 / 1.5);
  assert.deepEqual(h.rect, initial);
  h.motion.end();
  assert.equal(h.motion.phase, "idle");
});

test("pinch resists both size limits, announces a crossing once, and settles at the full limit", () => {
  for (const [scale, limit, over] of [
    [5, 1400, 1420],
    [0.1, 160, 147.2],
  ]) {
    const h = harness();
    h.motion.begin("pinch", center);
    h.motion.pinch(scale);
    close(h.rect.width, over);
    h.motion.pinch(scale > 1 ? 1.01 : 0.99);
    assert.equal(h.feedback, 1);
    h.motion.end();
    assert.equal(h.motion.phase, "spring");
    for (let i = 0; i < 8; i++) {
      h.tick();
      close(h.rect.width / h.rect.height, 16 / 9);
    }
    h.settle();
    close(h.rect.width, limit);
    contained(h.rect);
  }
});

test("pan accumulates fractional and out-of-bounds input relative to its initial origin", () => {
  const h = harness({ rect: { ...initial, x: 1070 } });
  h.motion.begin("pan", center);
  h.motion.pan(20, 0);
  close(h.rect.x, 1083.5);
  h.motion.pan(-0.25, 0.125);
  close(h.rect.x, 1083.4125);
  close(h.rect.y, 300.125);
  h.motion.pan(-19.75, -0.125);
  close(h.rect.x, 1070);
  h.motion.end(undefined, { cancelled: true });
  assert.deepEqual(h.cursorTargets, []);
});

test("terminal pan changes position while the preceding delivered event selects release velocity", () => {
  const h = harness();
  h.motion.begin("pan", center);
  h.motion.pan(32, 28);
  h.motion.pan(-20, -15, true);
  close(h.rect.x, 412);
  close(h.rect.y, 313);
  h.motion.end();
  assert.deepEqual(h.cursorTargets, [{ ...initial, x: 1070, y: 735 }]);
  h.tick(1);
  assert.ok(h.rect.x > 414.8, "the spring carries initial pan velocity");
  h.settle();
  assert.deepEqual(h.rect, h.cursorTargets[0]);
});

test("exactly six points and a delivered zero sample do not trigger a fling", () => {
  for (const [x, y] of [
    [6, 0],
    [0, 0],
  ]) {
    const h = harness();
    h.motion.begin("pan", center);
    h.motion.pan(40, 40);
    h.motion.pan(x, y);
    h.motion.pan(20, 20, true);
    h.motion.end();
    assert.equal(h.motion.phase, "idle");
    assert.deepEqual(h.cursorTargets, []);
    assert.equal(h.rect.x, 460 + x);
    assert.equal(h.rect.y, 360 + y);
  }
});

for (const [dx, dy, x, y] of [
  [80, 80, 1070, 735],
  [-80, 80, 10, 735],
  [80, -80, 1070, 35],
  [-80, -80, 10, 35],
]) {
  test(`diagonal (${dx}, ${dy}) settles at the selected inset corner`, () => {
    const h = harness();
    h.motion.begin("pan", center);
    h.motion.pan(dx, dy);
    h.motion.end();
    h.settle();
    assert.deepEqual(h.rect, { ...initial, x, y });
  });
}

test("the same horizontal movement can select different corners or none depending on the grab point", () => {
  for (const [y, expected] of [
    [160, 35],
    [650, 735],
    [400, 400],
  ]) {
    const h = harness({ rect: { ...initial, x: 1030, y } });
    h.motion.begin("pan", { x: 1040, y: y + 90 });
    h.motion.pan(20, 0);
    h.motion.end();
    h.settle();
    close(h.rect.y, expected);
    close(h.rect.x, y === 400 ? 1050 : 1070);
  }
});

test("release ends in the same geometry at different frame rates and on a negative-origin monitor", () => {
  const area = { x: -1400, y: -875, width: 1400, height: 900 };
  for (const frameTime of [8, 16, 50, 100_000]) {
    const h = harness({
      rect: { ...initial, x: -800, y: -500 },
      workArea: area,
      display: area,
    });
    h.motion.begin("pan");
    h.motion.pan(-80, -80);
    h.motion.end();
    for (let i = 0; i < 200 && h.motion.phase !== "idle"; i++) {
      h.tick(frameTime);
    }
    assert.equal(h.motion.phase, "idle");
    close(h.rect.x, -1390);
    close(h.rect.y, -865);
    contained(h.rect, area);
  }
});

test("a new gesture stops the spring at its current frame and invalidates queued callbacks", () => {
  const h = harness();
  h.motion.begin("pan");
  h.motion.pan(50, 50);
  h.motion.end();
  h.tick();
  const before = h.rect;
  h.motion.begin("pinch", center);
  h.cancelled.at(-1)(1000);
  assert.deepEqual(h.rect, before);
  assert.equal(h.motion.phase, "pinch");
});

test("an outward throw near the edge cannot carry the window to another monitor", () => {
  const h = harness({ rect: { ...initial, x: 1070, y: 730 } });
  h.motion.begin("pan");
  h.motion.pan(175, 125);
  h.motion.end();
  for (let i = 0; i < 60 && h.motion.phase !== "idle"; i++) {
    h.tick();
    assert.ok(h.rect.x <= 1080 + initial.width / 4);
    assert.ok(h.rect.y <= 745 + initial.height / 4);
  }
  h.settle();
  contained(h.rect);
});

test("native mouse drag observes AppKit and releases only with fresh velocity above the threshold", () => {
  for (const [dx, delay, reduce, flings] of [
    [18, 0, false, true],
    [7, 0, false, false],
    [40, 100, false, false],
    [18, 0, true, false],
  ]) {
    const h = harness({ reduce });
    h.motion.begin("mouse");
    h.tick(20);
    const moved = { ...initial, x: initial.x + dx };
    h.motion.observePosition(moved);
    h.tick(delay);
    assert.deepEqual(h.rect, initial);
    h.motion.end();
    assert.deepEqual(h.cursorTargets, []);
    assert.equal(h.motion.phase, flings ? "spring" : "idle");
    h.settle();
    assert.equal(h.rect.x, flings ? 1070 : moved.x);
  }
});

test("Reduce Motion applies the finger throw target without a spring", () => {
  const h = harness({ reduce: true });
  h.motion.begin("pan", center);
  h.motion.pan(40, 40);
  h.motion.end();
  assert.equal(h.motion.phase, "idle");
  assert.deepEqual(h.rect, { ...initial, x: 1070, y: 735 });
});

test("an explicit inset compresses for a nearly full-size window", () => {
  const large = { x: 0, y: 25, width: 1390, height: 900 };
  assert.deepEqual(cornerPiPRect(large, bounds, 16, 1, 1), { ...large, x: 5 });
});

function adapter(platform = "macosx") {
  const time = clock();
  const listeners = new Map();
  const observers = new Set();
  const attributes = new Map();
  const geometry = [];
  const cursorTargets = [];
  let enabled = true;
  let rect = { ...initial };
  const window = {
    screen: {
      left: screen.x,
      top: screen.y,
      width: screen.width,
      height: screen.height,
      availLeft: bounds.x,
      availTop: bounds.y,
      availWidth: bounds.width,
      availHeight: bounds.height,
    },
    windowUtils: {
      getZenPiPFrame: () => rect,
      setZenPiPFrame(x, y, width, height, release, haptic) {
        const next = { x, y, width, height };
        if (release) {
          cursorTargets.push(next);
        } else {
          rect = next;
          geometry.push({ ...rect, haptic });
        }
        return rect;
      },
    },
    performance: { now: time.now },
    matchMedia: () => ({ matches: false }),
    requestAnimationFrame: time.requestFrame,
    cancelAnimationFrame: time.cancelFrame,
    document: {
      fullscreenElement: null,
      documentElement: {
        setAttribute: (name, value) => attributes.set(name, value),
        removeAttribute: (name) => attributes.delete(name),
      },
      elementFromPoint: (x, y) =>
        x >= 0 && y >= 0 && x < rect.width && y < rect.height
          ? { closest: () => false }
          : null,
    },
    addEventListener: (type, listener) => listeners.set(type, listener),
    removeEventListener: (type) => listeners.delete(type),
  };
  const prefs = {
    getBoolPref: () => enabled,
    getIntPref: (_, fallback) => fallback,
    addObserver: (_, observer) => observers.add(observer),
    removeObserver: (_, observer) => observers.delete(observer),
  };
  const instance = new ZenPiPTrackpad(window, { platform, prefs });
  const event = (type, fields = {}) => {
    const e = {
      type,
      cancelable: true,
      isTrusted: true,
      deltaMode: 0,
      deltaX: 0,
      deltaY: 0,
      buttons: 0,
      clientX: 160,
      clientY: 90,
      screenX: 560,
      screenY: 390,
      preventDefault() {
        this.consumed = true;
      },
      stopPropagation() {},
      ...fields,
    };
    listeners.get(type)?.handleEvent(e);
    return e;
  };
  return {
    ...time,
    window,
    instance,
    event,
    listeners,
    observers,
    attributes,
    geometry,
    cursorTargets,
    get rect() {
      return rect;
    },
    set rect(value) {
      rect = value;
    },
    disable() {
      enabled = false;
      instance.observe();
    },
  };
}

test("the adapter coalesces fractional pan, retains outside input, and passes the final cursor target", () => {
  const a = adapter();
  assert.equal(a.event("MozZenPiPTrackpadStart").consumed, true);
  for (let i = 0; i < 5; i++) {
    a.event("MozZenPiPTrackpadPan", { deltaX: 0.4, deltaY: 0.1 });
  }
  assert.equal(a.geometry.length, 0);
  a.tick();
  assert.equal(a.geometry.length, 1);
  close(a.rect.x, 402);
  close(a.rect.y, 300.5);
  a.event("MozZenPiPTrackpadPan", { clientX: -200, deltaX: 25, deltaY: 25 });
  a.event("MozZenPiPTrackpadPan", { clientX: -200, deltaX: -1, detail: 1 });
  a.event("MozZenPiPTrackpadEnd");
  close(a.rect.x, 426);
  assert.deepEqual(a.cursorTargets, [{ ...initial, x: 1070, y: 735 }]);
  a.event("wheel", { deltaY: -100, mozIsMomentum: true });
  a.settle();
  assert.deepEqual(a.rect, a.cursorTargets[0]);
  assert.equal(a.attributes.size, 0);
});

test("fractional native pinch uses the exact scale, one resize per frame and no acknowledgement move", () => {
  const a = adapter();
  a.event("MozZenPiPTrackpadStart", {
    ctrlKey: true,
    clientX: 80,
    screenX: 480,
  });
  for (const deltaY of [0.1, 0.05, -0.02]) {
    a.event("MozZenPiPTrackpadPinch", { deltaY });
  }
  assert.equal(a.geometry.length, 0);
  a.tick();
  a.event("resize");
  a.event("resize");
  assert.equal(a.geometry.length, 1);
  assert.equal(a.instance.motion.phase, "pinch");
  close(a.rect.width, 320 * 1.1 * 1.05 * 0.98);
  close(a.rect.x + a.rect.width / 4, 480);
  a.event("MozZenPiPTrackpadEnd");
  assert.deepEqual(a.cursorTargets, [a.rect]);
});

test("terminal pinch flushes the last frame and cancellation discards an unapplied sample", () => {
  const a = adapter();
  a.event("MozZenPiPTrackpadStart", { ctrlKey: true });
  a.event("MozZenPiPTrackpadPinch", { deltaY: 0.25 });
  a.event("MozZenPiPTrackpadEnd");
  close(a.rect.width, 400);
  a.tick();
  a.event("MozZenPiPTrackpadStart", { ctrlKey: true });
  a.event("MozZenPiPTrackpadPinch", { deltaY: 0.25 });
  a.event("MozZenPiPTrackpadCancel");
  a.settle();
  close(a.rect.width, 400);
  assert.equal(a.cursorTargets.length, 1);
  assert.equal(a.attributes.size, 0);
});

test("the adapter interrupts motion for live resize, Escape, new input, preference, fullscreen, or unload", () => {
  for (const stop of [
    (a) => a.event("MozZenPiPLiveResize"),
    (a) => a.event("keydown", { key: "Escape" }),
    (a) => a.event("pointerdown"),
    (a) => a.event("MozZenPiPTrackpadCancel"),
    (a) => a.disable(),
    (a) => a.event("unload"),
    (a) => a.instance.suspendForFullscreen(),
    (a) => {
      a.rect = { ...initial, width: 500 };
      a.event("resize");
    },
    (a) => {
      a.window.screen.availLeft = -1400;
      a.tick();
    },
  ]) {
    const a = adapter();
    a.event("MozZenPiPTrackpadStart");
    a.event("MozZenPiPTrackpadPan", { deltaX: 40, deltaY: 40 });
    a.event("MozZenPiPTrackpadEnd");
    assert.equal(a.instance.motion.phase, "spring");
    stop(a);
    const before = a.rect;
    a.tick();
    assert.deepEqual(a.rect, before);
    assert.equal(a.instance.motion.phase, "idle");
    assert.equal(a.attributes.size, 0);
    a.instance.destroy();
    assert.equal(a.listeners.size, 0);
    assert.equal(a.observers.size, 0);
  }
});

test("incompatible gestures, fullscreen, controls, modifiers and untrusted input do not move the window", () => {
  for (const fields of [
    { clientX: -1 },
    { deltaMode: 1 },
    { metaKey: true },
    { altKey: true },
    { shiftKey: true },
    { buttons: 1 },
    { isTrusted: false },
    { deltaX: NaN },
  ]) {
    assert.equal(
      adapter().event("MozZenPiPTrackpadStart", fields).consumed,
      undefined,
    );
  }
  const a = adapter();
  assert.equal(
    a.event("MozZenPiPTrackpadPinch", { deltaY: 0.5 }).consumed,
    undefined,
  );
  a.window.document.elementFromPoint = () => ({ closest: () => true });
  assert.equal(a.event("MozZenPiPTrackpadStart").consumed, undefined);
  a.window.fullScreen = true;
  assert.equal(a.event("wheel", { deltaY: -40 }).consumed, undefined);
  assert.deepEqual(a.rect, initial);
});

test("unphased pixel wheel, Cmd corner placement and non-macOS window behavior remain available", () => {
  const a = adapter();
  assert.equal(a.event("wheel", { deltaY: -40 }).consumed, true);
  assert.equal(a.rect.y, 340);
  assert.equal(a.event("wheel", { ctrlKey: true, deltaY: -20 }).consumed, true);
  close(a.rect.width, 320 * Math.exp(0.2));
  assert.equal(a.instance.moveToCorner(-1, -1), true);
  assert.equal(a.rect.x, 16);
  assert.equal(a.rect.y, 41);
  for (const platform of ["win", "linux"]) {
    const other = adapter(platform);
    assert.equal(other.listeners.size, 0);
    assert.equal(other.instance.enabled, false);
  }
});
