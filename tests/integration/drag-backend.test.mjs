import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL("../../src/zen/drag-and-drop/ZenDragAndDrop.js", import.meta.url),
  "utf8",
);

for (const globalBackend of [true, false]) {
  test(`Zen tab dragging uses the ${globalBackend ? "stable window" : "module"} backend`, () => {
    class Backend {}
    const imports = [];
    const window = globalBackend ? { TabDragAndDrop: Backend } : {};
    vm.runInNewContext(source, {
      window,
      ChromeUtils: {
        importESModule(url, options) {
          assert.equal(
            globalBackend,
            false,
            "Stable startup must not import an absent module",
          );
          imports.push({ url, global: options.global });
          return { TabDragAndDrop: Backend };
        },
      },
    });
    assert.equal(Object.getPrototypeOf(window.ZenDragAndDrop), Backend);
    assert.deepEqual(
      imports,
      globalBackend
        ? []
        : [
            {
              url: "chrome://browser/content/tabbrowser/drag-and-drop.mjs",
              global: "current",
            },
          ],
    );
  });
}
