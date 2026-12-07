// Runs the complete canonical workspace class. Platform preferences and DOM
// attachment are boundaries; this is source-level evidence, not a native run.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

let source = readFileSync(
  new URL("../../src/zen/spaces/ZenSpace.mjs", import.meta.url),
  "utf8",
);
source = source
  .replace(/^import .*;$/gm, "")
  .replace("export class nsZenWorkspace", "class nsZenWorkspace");
const attachmentBoundary = new Error("Synthetic DOM attachment boundary");
class Element {
  constructor() {
    this.attrs = new Map();
    this.style = { transform: "translateX(33%)" };
  }
  hasAttribute(key) {
    return this.attrs.has(key);
  }
  getAttribute(key) {
    return this.attrs.get(key) ?? "";
  }
  setAttribute(key, value) {
    this.attrs.set(key, String(value));
  }
  removeAttribute(key) {
    this.attrs.delete(key);
  }
  toggleAttribute(key, value) {
    if (value) this.attrs.set(key, "");
    else this.attrs.delete(key);
  }
  delayConnectedCallback() {
    return this.deferAttachment ?? false;
  }
  appendChild() {
    throw attachmentBoundary;
  }
}
function setup() {
  const context = vm.createContext({
    MozXULElement: Element,
    nsZenFolder: class {},
    XPCOMUtils: { defineLazyPreferenceGetter() {} },
    customElements: { define() {} },
    CustomEvent: class {
      constructor(type) {
        this.type = type;
      }
    },
  });
  vm.runInContext(source + "\nglobalThis.Workspace = nsZenWorkspace;", context);
  return new context.Workspace();
}

test("an untouched inactive Space gets inert when first attached", () => {
  const space = setup();
  assert.equal(space.active, false);
  assert.throws(
    () => space.connectedCallback(),
    (error) => error === attachmentBoundary,
  );
  assert.equal(space.inert, true);
  assert.equal(space.hasAttribute("inert"), true);
});

test("assigning unchanged inactive state establishes inert", () => {
  const space = setup();
  space.active = false;
  assert.equal(space.active, false);
  assert.equal(space.inert, true);
  assert.equal(space.hasAttribute("inert"), true);
});

test("active changes keep transforms and invert only wrapper interactivity", () => {
  const space = setup();
  space.active = true;
  assert.equal(space.inert, false);
  assert.equal(space.hasAttribute("inert"), false);
  space.active = false;
  assert.equal(space.inert, true);
  assert.equal(space.hasAttribute("inert"), true);
  assert.equal(space.style.transform, "translateX(33%)");
});

test("unchanged inactive state repairs stale interactivity", () => {
  const space = setup();
  space.active = true;
  space.active = false;
  space.inert = false;
  space.active = false;
  assert.equal(space.inert, true);
  assert.equal(space.hasAttribute("inert"), true);
});

test("activating a locked Space leaves its inner scrollbox inert", () => {
  const space = setup();
  space.scrollbox = Object.assign(new Element(), {
    overflowing: false,
    dispatchEvent() {},
  });
  space.locked = true;
  space.active = true;
  assert.equal(space.inert, false);
  assert.equal(space.hasAttribute("inert"), false);
  assert.equal(space.scrollbox.hasAttribute("inert"), true);
  space.active = false;
  assert.equal(space.inert, true);
  assert.equal(space.hasAttribute("inert"), true);
  assert.equal(space.scrollbox.hasAttribute("inert"), true);
  space.active = true;
  space.locked = false;
  assert.equal(space.scrollbox.hasAttribute("inert"), false);
});

test("deferred attachment does not mutate reflected state during delay", () => {
  const space = setup();
  space.deferAttachment = true;
  space.connectedCallback();
  assert.equal(space.inert, false);
  assert.equal(space.hasAttribute("inert"), false);
});

test("workspace inert reflects native XUL state instead of an expando", () => {
  const space = setup();
  space.inert = true;
  assert.equal(space.hasAttribute("inert"), true);
  assert.equal(Object.hasOwn(space, "inert"), false);
  space.removeAttribute("inert");
  assert.equal(space.inert, false);
  space.setAttribute("inert", "");
  assert.equal(space.inert, true);
  space.inert = false;
  assert.equal(space.hasAttribute("inert"), false);
});
