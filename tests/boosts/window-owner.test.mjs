import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL("../../src/zen/boosts/ZenBoostsManager.sys.mjs", import.meta.url),
  "utf8"
);
const method = source.match(/^  updateBoostSizeOverride\([^]*?^  \}/m);
assert.ok(method, "Exercise the canonical Boosts zoom method");

function manager() {
  return vm.runInNewContext(`({${method[0]}})`, {
    window: {
      FullZoom: {
        setZoom() {
          assert.fail("Zoom must use the browser's document window");
        }
      }
    }
  });
}

function owner(calls) {
  return { FullZoom: { setZoom: (...args) => calls.push(args) } };
}

test("Boosts zoom uses the Firefox 160 documentGlobal without ownerGlobal", () => {
  const calls = [];
  const browser = { documentGlobal: owner(calls) };
  manager().updateBoostSizeOverride(browser, 1.25);
  assert.deepEqual(calls, [[1.25, browser]]);
});

test("Boosts default zoom stays unchanged unless explicitly reset", () => {
  const calls = [];
  const browser = { documentGlobal: owner(calls) };
  const boosts = manager();
  boosts.updateBoostSizeOverride(browser, 1);
  assert.deepEqual(calls, []);
  boosts.updateBoostSizeOverride(browser, 1, true);
  assert.deepEqual(calls, [[1, browser]]);
});

test("Boosts ignores absent, zero and non-finite zoom values", () => {
  const calls = [];
  const browser = { documentGlobal: owner(calls) };
  const boosts = manager();
  for (const value of [undefined, null, 0, NaN, Infinity, -Infinity]) {
    boosts.updateBoostSizeOverride(browser, value, true);
  }
  assert.deepEqual(calls, []);
});

test("Boosts zoom follows a browser adopted into another document", () => {
  const first = [];
  const second = [];
  const browser = { documentGlobal: owner(first) };
  const boosts = manager();
  boosts.updateBoostSizeOverride(browser, 1.25);
  browser.documentGlobal = owner(second);
  boosts.updateBoostSizeOverride(browser, 1.5);
  assert.equal(first.length, 1);
  assert.equal(second.length, 1);
  assert.deepEqual(second[0], [1.5, browser]);
});

test("Boosts zoom tolerates a detached browser or unavailable FullZoom", () => {
  const boosts = manager();
  assert.doesNotThrow(() =>
    boosts.updateBoostSizeOverride({ documentGlobal: null }, 1.25)
  );
  assert.doesNotThrow(() =>
    boosts.updateBoostSizeOverride({ documentGlobal: {} }, 1.25)
  );
});
