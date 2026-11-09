import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

function loadClass(path, name) {
  const source = readFileSync(new URL(path, import.meta.url), "utf8")
    .replace(/const \{ gZenBoostsManager \} = ChromeUtils\.importESModule\([\s\S]*?\);/, "")
    .replace(`export class ${name}`, `this.${name} = class ${name}`);
  const context = vm.createContext({
    Ci: { nsIStyleSheetService: { USER_SHEET: 1 } },
    ChromeUtils: { defineESModuleGetters() {} },
    JSWindowActorChild: class {},
  });
  vm.runInContext(source, context);
  return context[name];
}
const Editor = loadClass("../../src/zen/boosts/ZenBoostsEditor.mjs", "nsZenBoostEditor");
const Child = loadClass("../../src/zen/boosts/actors/ZenBoostsChild.sys.mjs", "ZenBoostsChild");

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function editorWith(query) {
  const editor = Object.create(Editor.prototype);
  const writes = [];
  Object.defineProperty(editor, "zenBoostsParent", { value: { sendQuery: query } });
  Object.assign(editor, {
    _closed: false, currentBoostData: null, uninit() {}, disableAllPickers() {},
    doc: { getElementById: id => ({ setAttribute: (...args) => writes.push([id, ...args]) }) },
  });
  return { editor, writes };
}

for (const method of ["onUpdateZapButtonVisual", "onUpdatePickerButtonVisual"]) {
  test(`${method}: pending actor cancellation after close does not write to the closed editor`, async () => {
    const pending = deferred();
    let queries = 0;
    const { editor, writes } = editorWith(() => { queries++; return pending.promise; });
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
    Promise.resolve(name === "ZenBoost:SelectorPickerModeEnabled" || data?.mode === "zap")
  );
  await editor.onUpdateZapButtonVisual();
  await editor.onUpdatePickerButtonVisual();
  assert.deepEqual(writes, [
    ["zen-boost-zap", "enabled", "true"],
    ["zen-boost-focus", "enabled", "false"],
    ["zen-boost-css-picker", "enabled", "true"],
  ]);
});

function childWith(query) {
  const child = new Child();
  Object.assign(child, {
    browsingContext: { topWindow: { location: { host: "example.com" } } },
    document: { removeEventListener() {} },
    sendQuery: query,
  });
  return child;
}
test("navigation cancels a pending document Boost lookup and prevents future queries", async () => {
  const pending = deferred();
  let queries = 0;
  const child = childWith(() => { queries++; return pending.promise; });
  const result = child.getWebsiteBoost();
  child.didDestroy();
  pending.reject(new Error("document actor destroyed"));
  assert.equal(await result, null);
  assert.equal(await child.getWebsiteBoost(), null);
  assert.equal(queries, 1);
});
test("live document lookup errors remain visible and successful Boost data is preserved", async () => {
  const error = new Error("live document failed");
  await assert.rejects(childWith(() => Promise.reject(error)).getWebsiteBoost(), value => value === error);
  const boost = { boostEntry: { boostData: { customCSS: "p { color: red; }" } } };
  assert.equal(await childWith(() => Promise.resolve(boost)).getWebsiteBoost(), boost);
});
