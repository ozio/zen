import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL(
    "../../src/zen/little-window/ZenLittleWindowChrome.mjs",
    import.meta.url
  ),
  "utf8"
);
function method(name) {
  const start = source.indexOf(`  #${name}(`);
  assert.notEqual(start, -1);
  const end = source.indexOf("\n  }", start);
  assert.notEqual(end, -1);
  return source.slice(start + 2, end + 4).replaceAll("#", "_");
}
const host = vm.runInNewContext(
  `({${method("updateDownload")},${method("failureText")}})`,
  {
    lazy: {
      DownloadUtils: { getDownloadStatus: bytes => [`${bytes} bytes`, 0] },
      isBlocked: download => !!download.error?.becauseBlockedByReputationCheck,
      blockedText: () => "blocked",
      downloadString: id => id,
    },
  }
);
function update(fields) {
  const attrs = new Set();
  const style = new Map();
  const label = {};
  const card = {
    toggleAttribute(name, value) {
      if (value) attrs.add(name);
      else attrs.delete(name);
    },
    querySelector: () => label,
    style: { setProperty: (key, value) => style.set(key, value) },
  };
  host._updateDownload(card, {
    stopped: true,
    succeeded: false,
    canceled: false,
    error: null,
    ...fields,
  });
  return { attrs, style, label };
}
test("a queued download has no failure or running status", () => {
  const result = update({});
  assert.deepEqual([...result.attrs], []);
  assert.equal(result.label.value, undefined);
});
test("running download retains its numeric progress", () => {
  const result = update({
    stopped: false,
    hasProgress: true,
    progress: 40,
    currentBytes: 400,
    totalBytes: 1000,
  });
  assert.deepEqual([...result.attrs], ["downloading"]);
  assert.equal(
    result.style.get("--zen-little-window-download-progress"),
    "40%"
  );
  assert.equal(result.label.value, "400 bytes");
});
test("actual download errors retain a visible failure state", () => {
  const result = update({ error: { becauseSourceFailed: true } });
  assert.deepEqual([...result.attrs], ["failed"]);
  assert.equal(result.label.value, "downloads-state-failed");
});
test("cancelled download retains its cancellation label", () => {
  const result = update({ canceled: true });
  assert.deepEqual([...result.attrs], ["failed"]);
  assert.equal(result.label.value, "downloads-state-canceled");
});
test("successful download returns to the source label", () => {
  const result = update({ succeeded: true });
  assert.deepEqual([...result.attrs], ["done"]);
  assert.equal(result.label.value, undefined);
});
