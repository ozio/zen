import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function loadClass(path, name, modules = {}) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(
      /const \{ gZenBoostsManager \} = ChromeUtils\.importESModule\([\s\S]*?\);/,
      ""
    )
    .replace(`export class ${name}`, `this.${name} = class ${name}`);
  const context = vm.createContext({
    Ci: { nsIStyleSheetService: { USER_SHEET: 1 } },
    ChromeUtils: {
      defineESModuleGetters(target) {
        Object.assign(target, modules);
      }
    },
    JSWindowActorChild: class {}
  });
  vm.runInContext(source, context);
  return context[name];
}
const Editor = loadClass(
  "../../src/zen/boosts/ZenBoostsEditor.mjs",
  "nsZenBoostEditor"
);

class Overlay {
  constructor(document, actor, mode) {
    this.document = document;
    this.mode = typeof mode === "string" ? mode : "picker";
    document.overlays.push(["create", this.mode]);
  }

  initialize() {
    this.document.overlays.push(["initialize", this.mode]);
  }

  tearDown() {
    this.document.overlays.push(["tearDown", this.mode]);
  }
}

const Child = loadClass(
  "../../src/zen/boosts/actors/ZenBoostsChild.sys.mjs",
  "ZenBoostsChild",
  { ZapOverlay: Overlay, SelectorComponent: Overlay }
);

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function editorWith(query) {
  const editor = Object.create(Editor.prototype);
  const writes = [];
  Object.defineProperty(editor, "zenBoostsParent", {
    value: { sendQuery: query }
  });
  Object.assign(editor, {
    _closed: false,
    currentBoostData: null,
    uninit() {},
    disableAllPickers() {},
    doc: {
      getElementById: id => ({
        setAttribute: (...args) => writes.push([id, ...args])
      })
    }
  });
  return { editor, writes };
}

for (const method of [
  "onUpdateZapButtonVisual",
  "onUpdatePickerButtonVisual"
]) {
  test(`${method}: pending actor cancellation after close does not write to the closed editor`, async () => {
    const pending = deferred();
    let queries = 0;
    const { editor, writes } = editorWith(() => {
      queries++;
      return pending.promise;
    });
    const result = editor[method]();
    editor.handleClose();
    assert.equal(editor._closed, true);
    pending.reject(new Error("actor destroyed"));
    await result;
    assert.equal(queries, 1);
    assert.deepEqual(writes, []);
  });
  test(`${method}: a late successful reply cannot update a closed editor`, async () => {
    const pending = deferred();
    const { editor, writes } = editorWith(() => pending.promise);
    const result = editor[method]();
    editor.handleClose();
    pending.resolve(true);
    await result;
    assert.deepEqual(writes, []);
  });
  test(`${method}: live actor failures remain visible`, async () => {
    const error = new Error("live query failed");
    const { editor } = editorWith(() => Promise.reject(error));
    await assert.rejects(editor[method](), value => value === error);
  });
}

test("live editor updates Zap, Focus and picker button states", async () => {
  const { editor, writes } = editorWith((name, data) =>
    Promise.resolve(
      name === "ZenBoost:SelectorPickerModeEnabled" || data?.mode === "zap"
    )
  );
  await editor.onUpdateZapButtonVisual();
  await editor.onUpdatePickerButtonVisual();
  assert.deepEqual(writes, [
    ["zen-boost-zap", "enabled", "true"],
    ["zen-boost-focus", "enabled", "false"],
    ["zen-boost-css-picker", "enabled", "true"]
  ]);
});

function childWith(query, { host = "example.com", matches = [] } = {}) {
  const child = new Child();
  const queries = [];
  const messages = [];
  const domReads = [];
  const overlays = [];
  const listeners = new Set();
  Object.assign(child, {
    browsingContext: { topWindow: { location: { host } } },
    document: {
      overlays,
      addEventListener: name => listeners.add(name),
      removeEventListener: name => listeners.delete(name),
      querySelector(selector) {
        domReads.push(selector);
        if (selector === "[") {
          throw new SyntaxError("Invalid selector");
        }
        return matches.includes(selector) ? {} : null;
      }
    },
    sendQuery(name, data) {
      queries.push([name, data]);
      return query(name, data);
    },
    sendAsyncMessage: (...args) => messages.push(args)
  });
  return { child, queries, messages, domReads, overlays, listeners };
}

test("document selector lookup: navigation cancels a pending reply and prevents future queries", async () => {
  const pending = deferred();
  const { child, queries } = childWith(() => pending.promise);
  const result = child.getZapSelectors();
  child.didDestroy();
  pending.reject(new Error("document actor destroyed"));
  assert.equal(await result, null);
  Object.defineProperty(child, "browsingContext", {
    get() {
      throw new Error("Destroyed document must not be accessed");
    }
  });
  assert.equal(await child.getZapSelectors(), null);
  assert.equal(queries.length, 1);
});

test("document selector lookup: a late successful reply is discarded after destruction", async () => {
  const pending = deferred();
  const { child } = childWith(() => pending.promise);
  const result = child.getZapSelectors();
  child.didDestroy();
  pending.resolve({ zapSelectors: [".ad"], focusSelectors: ["article"] });
  assert.equal(await result, null);
});

test("document selector lookup: live asynchronous errors remain visible", async () => {
  const error = new Error("live document failed");
  const { child } = childWith(() => Promise.reject(error));
  await assert.rejects(child.getZapSelectors(), value => value === error);
});

test("document selector lookup: live synchronous actor errors remain visible", async () => {
  const error = new Error("live actor unavailable");
  const { child } = childWith(() => {
    throw error;
  });
  // Promise.resolve().then also handles the unguarded upstream's synchronous API.
  await assert.rejects(
    Promise.resolve().then(() => child.getZapSelectors()),
    value => value === error
  );
});

test("document selector lookup: the parent determines the domain and returns live selectors", async () => {
  const selectors = { zapSelectors: [".ad"], focusSelectors: ["article"] };
  const { child, queries } = childWith(() => Promise.resolve(selectors), {
    host: "example.com:443"
  });
  assert.equal(await child.getZapSelectors(), selectors);
  assert.deepEqual(queries, [["ZenBoost:GetZapSelectors", undefined]]);
});

test("a delayed script reply cannot touch a destroyed document", async () => {
  const pending = deferred();
  const { child, queries } = childWith(() => pending.promise);
  const event = { type: "DOMContentLoaded", target: child.document };
  Object.defineProperty(child, "contentWindow", {
    get() {
      throw new Error("Destroyed content window must not be accessed");
    }
  });
  child.handleEvent(event);
  child.didDestroy();
  pending.resolve("void 0");
  await pending.promise;
  child.handleEvent(event);
  assert.deepEqual(queries, [["ZenBoost:GetScript", undefined]]);
});

test("document selector lookup: hostless pages do not send a query", async () => {
  const { child, queries } = childWith(
    () => {
      throw new Error("Unexpected query");
    },
    {
      host: ""
    }
  );
  assert.equal(await child.getZapSelectors(), null);
  assert.deepEqual(queries, []);
});

test("a page without an active boost is queried only once for its entries", async () => {
  const { child, queries } = childWith(() => Promise.resolve(null));
  assert.equal(
    await child.receiveMessage({ name: "ZenBoost:ZapModeAny" }),
    false
  );
  assert.equal(queries.length, 1);
});

for (const [mode, matches, expected] of [
  ["zap", [], true],
  ["focus", [], false],
  ["focus", ["article"], true],
  [undefined, [], true]
]) {
  test(`selector entries: ${mode ?? "either"} with ${matches.length} focus matches returns ${expected}`, async () => {
    const selectors = {
      zapSelectors: [".ad"],
      focusSelectors: ["article", "["]
    };
    const { child, queries } = childWith(() => Promise.resolve(selectors), {
      matches
    });
    assert.equal(
      await child.receiveMessage({
        name: "ZenBoost:ZapModeAny",
        data: { mode }
      }),
      expected
    );
    assert.equal(queries.length, 1);
  });
}

for (const outcome of ["cancelled", "successful"]) {
  test(`focus toggle cannot touch the document or start an overlay after a ${outcome} late reply`, async () => {
    const pending = deferred();
    const { child, queries, messages, domReads, overlays } = childWith(
      () => pending.promise,
      {
        matches: ["article"]
      }
    );
    const result = child.receiveMessage({
      name: "ZenBoost:ToggleZapMode",
      data: { mode: "focus" }
    });
    child.didDestroy();
    if (outcome === "cancelled") {
      pending.reject(new Error("document actor destroyed"));
    } else {
      pending.resolve({ zapSelectors: [], focusSelectors: ["article"] });
    }
    await result;
    assert.equal(queries.length, 1);
    assert.deepEqual(messages, []);
    assert.deepEqual(domReads, []);
    assert.deepEqual(overlays, []);
  });
}

test("a live focus toggle reports its query failure to the message caller", async () => {
  const error = new Error("live focus query failed");
  const { child } = childWith(() => Promise.reject(error));
  await assert.rejects(
    child.receiveMessage({
      name: "ZenBoost:ToggleZapMode",
      data: { mode: "focus" }
    }),
    value => value === error
  );
});

test("a live focus toggle clears only matching focus selectors", async () => {
  const { child, queries, messages, overlays } = childWith(
    name =>
      Promise.resolve(
        name === "ZenBoost:GetZapSelectors"
          ? {
              zapSelectors: [".ad"],
              focusSelectors: ["article", "aside", "["]
            }
          : null
      ),
    { matches: ["article"] }
  );
  await child.receiveMessage({
    name: "ZenBoost:ToggleZapMode",
    data: { mode: "focus" }
  });
  assert.equal(queries.length, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(queries[1])), [
    "ZenBoost:ZapSelector",
    {
      action: "clear",
      selector: "*",
      mode: "focus",
      selectors: ["article"]
    }
  ]);
  assert.deepEqual(
    messages.map(([, data]) => data.topic),
    ["zap-list-update", "zap-state-update"]
  );
  assert.deepEqual(overlays, []);
});

test("a live focus toggle without matching entries starts its overlay", async () => {
  const { child, overlays, listeners } = childWith(() =>
    Promise.resolve({
      zapSelectors: [],
      focusSelectors: ["aside", "["]
    })
  );
  await child.receiveMessage({
    name: "ZenBoost:ToggleZapMode",
    data: { mode: "focus" }
  });
  assert.deepEqual(overlays, [
    ["create", "focus"],
    ["initialize", "focus"]
  ]);
  assert.ok(listeners.size > 0);
  child.didDestroy();
  assert.equal(listeners.size, 0);
});

for (const [message, mode] of [
  ["ZenBoost:ToggleZapMode", "zap"],
  ["ZenBoost:TogglePickerMode", "picker"]
]) {
  test(`${mode} ends on pagehide even when the actor survives navigation`, async () => {
    const { child, overlays, listeners, messages } = childWith(() =>
      Promise.resolve(null)
    );
    await child.receiveMessage({ name: message });
    child.handleEvent({ type: "pagehide", target: {} });
    assert.ok(listeners.size > 0);
    child.handleEvent({ type: "pagehide", target: child.document });
    assert.equal(listeners.size, 0);
    assert.deepEqual(overlays.at(-1), ["tearDown", mode]);
    if (mode === "zap") {
      assert.deepEqual(
        messages
          .filter(([name]) => name === "ZenBoost:ZapBarState")
          .map(([, data]) => data.visible),
        [true, false]
      );
    }
    await child.receiveMessage({ name: message });
    assert.ok(listeners.size > 0);
    child.didDestroy();
    assert.equal(listeners.size, 0);
  });

  test(`${mode} teardown releases its overlay without messaging a destroyed actor`, async () => {
    const { child, queries, overlays, listeners } = childWith(() =>
      Promise.resolve(null)
    );
    await child.receiveMessage({ name: message });
    child.sendAsyncMessage = () => {
      throw new Error("Actor is destroyed");
    };
    assert.doesNotThrow(() => child.didDestroy());
    assert.deepEqual(overlays, [
      ["create", mode],
      ["initialize", mode],
      ["tearDown", mode]
    ]);
    assert.equal(listeners.size, 0);
    await child.receiveMessage({ name: message });
    assert.equal(overlays.length, 3);
    assert.deepEqual(queries, []);
    assert.doesNotThrow(() => child.sendZapBarUpdate([]));
    assert.doesNotThrow(() => child.sendNotify("zap-state-update"));
  });
}

test("live zap bar and notification send failures remain visible", () => {
  const { child } = childWith(() => Promise.resolve(null));
  const error = new Error("live send failed");
  child.sendAsyncMessage = () => {
    throw error;
  };
  assert.throws(
    () => child.sendZapBarUpdate([]),
    value => value === error
  );
  assert.throws(
    () => child.sendNotify("zap-state-update"),
    value => value === error
  );
});

for (const message of ["ZenBoost:ToggleZapMode", "ZenBoost:TogglePickerMode"]) {
  test(`${message} reports live overlay send failures to its message caller`, async () => {
    const { child } = childWith(() => Promise.resolve(null));
    const error = new Error("live overlay send failed");
    child.sendAsyncMessage = () => {
      throw error;
    };
    await assert.rejects(
      child.receiveMessage({ name: message }),
      value => value === error
    );
    child.didDestroy();
  });
}
