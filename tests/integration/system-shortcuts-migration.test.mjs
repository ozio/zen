import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const root = new URL("../../", import.meta.url);
const path = new URL("src/zen/kbs/ZenKeyboardShortcuts.sys.mjs", root);
let source = readFileSync(path, "utf8")
  .replace(/^import .*;\n/gm, "")
  .replaceAll("export ", "");

function harness(assigned = true) {
  const changes = [],
    removed = [];
  const keys = new Map();
  const defaults = new Map();
  const custom = {
    isSystemAssigned: (key) => key.hasAttribute("data-has-system-shortcut"),
    getDefaultKey: (id) => defaults.get(id) ?? null,
    changeKey: (id, binding) => changes.push({ id, binding }),
  };
  const legacy = { shortcuts: [] };
  const window = { document: { getElementById: (id) => keys.get(id) ?? null } };
  const context = vm.createContext({
    AppConstants: { platform: "macosx" },
    PathUtils: {
      profileDir: "/synthetic",
      join: (...parts) => parts.join("/"),
    },
    IOUtils: {
      readJSON: async () => legacy,
      remove: async (path) => removed.push(path),
    },
    Services: { prefs: { clearUserPref() {} } },
    ChromeUtils: {
      defineESModuleGetters: (lazy) =>
        Object.assign(lazy, { CustomKeys: custom }),
      defineLazyGetter() {},
    },
    console,
  });
  vm.runInContext(
    source + "\nglobalThis.subject = ZenKeyboardShortcuts;",
    context,
  );
  const add = (
    id,
    builtin,
    imported,
    { fluent = false, existing = false, legacyId = id } = {},
  ) => {
    const attrs = assigned
      ? {
          "data-has-system-shortcut": "true",
          key: "Y",
          modifiers: "accel,shift",
          "data-builtin-modifiers": "accel",
          [fluent ? "data-builtin-l10n-id" : "data-builtin-key"]: fluent
            ? "synthetic-key"
            : builtin,
        }
      : { key: builtin, modifiers: "accel" };
    keys.set(id, {
      tagName: "key",
      getAttribute: (name) => attrs[name] ?? "",
      hasAttribute: (name) => name in attrs,
      ownerDocument: {
        l10n: {
          formatMessages: async () => [
            { attributes: [{ name: "key", value: builtin }] },
          ],
        },
      },
    });
    legacy.shortcuts.push({
      id: legacyId,
      key: imported,
      modifiers: { Meta: true },
    });
    if (existing) defaults.set(id, { modifiers: "accel", key: builtin });
    return attrs;
  };
  return { subject: context.subject, window, add, changes, removed };
}

test("legacy defaults under a macOS system assignment do not become custom bindings", async () => {
  const h = harness();
  const attrs = h.add("default", "K", "K");
  await h.subject.migrateLegacyShortcuts(h.window);
  assert.deepEqual(h.changes, []);
  assert.equal(attrs.key, "Y");
  assert.equal(h.removed.length, 1);
});

test("Fluent builtin defaults are compared instead of the active system key", async () => {
  const h = harness();
  h.add("fluent-default", "L", "L", { fluent: true });
  await h.subject.migrateLegacyShortcuts(h.window);
  assert.deepEqual(h.changes, []);
});

test("genuine legacy customization migrates and existing CustomKeys customization wins", async () => {
  const h = harness();
  const attrs = h.add("custom", "K", "Z");
  h.add("existing", "M", "N", { existing: true });
  await h.subject.migrateLegacyShortcuts(h.window);
  assert.deepEqual(JSON.parse(JSON.stringify(h.changes)), [
    { id: "custom", binding: { modifiers: "accel", key: "Z" } },
  ]);
  assert.equal(attrs.key, "Y");
});

test("ordinary bindings still migrate against their direct attributes", async () => {
  const h = harness(false);
  h.add("default", "K", "K");
  h.add("custom", "M", "N");
  await h.subject.migrateLegacyShortcuts(h.window);
  assert.deepEqual(JSON.parse(JSON.stringify(h.changes)), [
    { id: "custom", binding: { modifiers: "accel", key: "N" } },
  ]);
});

test("the legacy macOS settings key follows the renamed cross-platform key", async () => {
  const h = harness(false);
  h.add("key_preferences", ",", "Z", { legacyId: "key_preferencesCmdMac" });
  await h.subject.migrateLegacyShortcuts(h.window);
  assert.deepEqual(JSON.parse(JSON.stringify(h.changes)), [
    { id: "key_preferences", binding: { modifiers: "accel", key: "Z" } },
  ]);
});

test("an existing settings customization wins over its renamed legacy entry", async () => {
  const h = harness(false);
  h.add("key_preferences", ",", "Z", {
    legacyId: "key_preferencesCmdMac",
    existing: true,
  });
  await h.subject.migrateLegacyShortcuts(h.window);
  assert.deepEqual(h.changes, []);
  assert.equal(h.removed.length, 1);
});
