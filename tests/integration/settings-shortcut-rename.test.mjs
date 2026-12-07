import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import test from "node:test";
import vm from "node:vm";

const root = fileURLToPath(new URL("../../", import.meta.url));
const relative = "browser/components/customkeys/CustomKeys.sys.mjs";
const imported = join(root, "engine", relative);
let source;
if (existsSync(imported)) {
  source = readFileSync(imported, "utf8");
} else {
  // The pre-import check executes the complete canonical patch on verified
  // pristine input. Final checks read the actual imported Gecko module.
  const pristine = process.env.ZEN_TEST_GECKO_SOURCE_ROOT;
  assert.ok(pristine, "Pre-import checks require verified Gecko source");
  mkdirSync(join(root, ".zen-local"), { recursive: true });
  const scratch = mkdtempSync(join(root, ".zen-local", "customkeys-test-"));
  try {
    const file = join(scratch, relative);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, readFileSync(join(pristine, relative)));
    const result = spawnSync("git", ["apply", "--"], {
      cwd: scratch,
      env: {
        ...process.env,
        GIT_CEILING_DIRECTORIES: join(root, ".zen-local"),
      },
      input: readFileSync(
        join(
          root,
          "src/browser/components/customkeys/CustomKeys-sys-mjs.patch",
        ),
      ),
    });
    assert.equal(result.status, 0, result.stderr?.toString());
    source = readFileSync(file, "utf8");
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
source = source
  .replace(/^import .*;$/gm, "")
  .replace("export const CustomKeys", "const CustomKeys");

function setup(data, { current = true, systemAssigned = false } = {}) {
  const config = {
    data: structuredClone(data),
    saves: 0,
    load: async () => {},
    saveSoon() {
      this.saves++;
    },
  };
  const key = {
    tagName: "key",
    attrs: new Map([
      ["key", ","],
      ["modifiers", "accel"],
    ]),
    getAttribute(name) {
      return this.attrs.get(name) ?? "";
    },
    setAttribute(name, value) {
      this.attrs.set(name, value);
    },
    removeAttribute(name) {
      this.attrs.delete(name);
    },
    hasAttribute(name) {
      return this.attrs.has(name);
    },
  };
  if (systemAssigned) {
    key.attrs.set("data-has-system-shortcut", "true");
    key.attrs.set("data-builtin-key", ",");
    key.attrs.set("data-builtin-modifiers", "accel");
    key.attrs.set("key", "S");
    key.attrs.set("modifiers", "accel,alt");
  }
  const window = {
    closed: false,
    MutationObserver: class {
      observe() {}
    },
    document: {
      getElementById: (id) =>
        id === (current ? "key_preferences" : "key_preferencesCmdMac")
          ? key
          : null,
      getElementsByTagName: () => [],
    },
  };
  const context = vm.createContext({
    JSONFile: class {
      constructor() {
        return config;
      }
    },
    PathUtils: { join, profileDir: "synthetic-profile" },
    ChromeUtils: {
      defineESModuleGetters: (lazy) => {
        lazy.ZenKeyboardShortcuts = { migrateLegacyShortcuts: async () => {} };
      },
    },
  });
  vm.runInContext(
    source + "\nglobalThis.applyWindow = applyToNewWindow;",
    context,
  );
  return { config, key, window, apply: () => context.applyWindow(window) };
}

test("renamed Settings key retains the full custom binding and website policy", async () => {
  const binding = {
    key: "P",
    modifiers: "accel,shift",
    "zen-website-conflict": "website",
  };
  const s = setup({ key_preferencesCmdMac: binding });
  await s.apply();
  assert.deepEqual(s.config.data.key_preferences, binding);
  assert.ok(!Object.hasOwn(s.config.data, "key_preferencesCmdMac"));
  assert.equal(s.key.attrs.get("key"), "P");
  assert.equal(s.key.attrs.get("zen-website-conflict"), "website");
  assert.equal(s.config.saves, 1);
});

test("an explicitly disabled Settings key remains disabled after the rename", async () => {
  const s = setup({ key_preferencesCmdMac: {} });
  await s.apply();
  assert.deepEqual(s.config.data.key_preferences, {});
  assert.ok(!s.key.attrs.has("key") && !s.key.attrs.has("modifiers"));
});

test("a current-ID customization wins over the old-ID record", async () => {
  const current = { keycode: "VK_F7", modifiers: "accel" };
  const s = setup({
    key_preferencesCmdMac: { key: "P" },
    key_preferences: current,
  });
  await s.apply();
  assert.deepEqual(s.config.data.key_preferences, current);
  assert.equal(s.key.attrs.get("keycode"), "VK_F7");
  assert.ok(!Object.hasOwn(s.config.data, "key_preferencesCmdMac"));
});

test("system menu assignment stays effective while the renamed customization updates its builtin layer", async () => {
  const s = setup(
    {
      key_preferencesCmdMac: {
        key: "P",
        modifiers: "accel,shift",
        "zen-website-conflict": "website",
      },
    },
    { systemAssigned: true },
  );
  await s.apply();
  assert.equal(s.key.attrs.get("key"), "S");
  assert.equal(s.key.attrs.get("modifiers"), "accel,alt");
  assert.equal(s.key.attrs.get("data-builtin-key"), "P");
  assert.equal(s.key.attrs.get("zen-website-conflict"), "website");
});

test("the old key remains untouched in a window without the renamed command", async () => {
  const s = setup({ key_preferencesCmdMac: { key: "P" } }, { current: false });
  await s.apply();
  assert.deepEqual(s.config.data.key_preferencesCmdMac, { key: "P" });
  assert.ok(!Object.hasOwn(s.config.data, "key_preferences"));
  assert.equal(s.config.saves, 0);
});

test("loading another window does not repeat or overwrite the migration", async () => {
  const s = setup({ key_preferencesCmdMac: { key: "P" } });
  await s.apply();
  await s.apply();
  assert.equal(s.config.saves, 1);
  assert.equal(s.key.attrs.get("key"), "P");
});

test("a closed window cannot persist a shortcut migration", async () => {
  const s = setup({ key_preferencesCmdMac: {} });
  s.window.closed = true;
  await s.apply();
  assert.equal(s.config.saves, 0);
  assert.ok(Object.hasOwn(s.config.data, "key_preferencesCmdMac"));
});
