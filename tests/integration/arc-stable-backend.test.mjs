import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import vm from "node:vm";

const path = "browser/components/migration/ChromeProfileMigrator.sys.mjs";
const pristine = process.env.ZEN_TEST_GECKO_SOURCE_ROOT;
const gecko = pristine
  ? readFileSync(join(pristine, path), "utf8")
  : execFileSync("git", ["show", `HEAD:${path}`], {
      cwd: new URL("../../engine/", import.meta.url),
      encoding: "utf8",
    });
const arc = gecko.match(
  /export class ArcProfileMigrator extends ChromeProfileMigrator \{[\s\S]*?\n\}/,
)?.[0];
assert.ok(arc, "The pinned Firefox engine must provide the Arc backend");

const source = readFileSync(
  new URL(
    "../../src/zen/migration/ZenProfileMigrators.sys.mjs",
    import.meta.url,
  ),
  "utf8",
)
  .replace(/^import \{[\s\S]*?\} from "[^"]+";\n/gm, "")
  .replaceAll("export ", "");

test("stable Arc migration keeps the Zen sidebar resource and its last-used date", async () => {
  const history = { type: 2 };
  const bookmarks = { type: 1 };
  class Backend {
    async hasPermissions() {
      return true;
    }
    async getResources() {
      return [history, bookmarks];
    }
    async getLastUsedDate() {
      return new Date(10);
    }
    async _getChromeUserDataPathIfExists() {
      return "/synthetic/Arc/User Data";
    }
  }
  const context = vm.createContext({
    ChromeProfileMigrator: Backend,
    MigrationUtils: { resourceTypes: { BOOKMARKS: 1 } },
    ChromeUtils: { defineESModuleGetters() {}, defineLazyGetter() {} },
    PathUtils: { parent: dirname, join: (...parts) => parts.join("/") },
    IOUtils: {
      stat: async (path) => {
        assert.equal(path, "/synthetic/Arc/StorableSidebar.json");
        return { lastModified: 30 };
      },
    },
  });
  vm.runInContext(
    arc.replace(
      "export class ArcProfileMigrator",
      "class FirefoxArcProfileMigrator",
    ) +
      "\n" +
      source +
      "\nglobalThis.Migrator = ArcProfileMigrator;",
    context,
  );
  const migrator = new context.Migrator();
  const profile = { id: "synthetic" };
  const sidebar = { type: "zen-spaces" };
  let sidebarCalls = 0;
  migrator._getSidebarResource = async (value) => {
    sidebarCalls++;
    assert.equal(value, profile);
    return sidebar;
  };
  assert.deepEqual(Array.from(await migrator.getResources(profile)), [
    history,
    sidebar,
  ]);
  assert.equal(sidebarCalls, 1);
  migrator.hasPermissions = async () => false;
  assert.deepEqual(Array.from(await migrator.getResources(profile)), [history]);
  assert.equal(sidebarCalls, 1, "No sidebar access without permission");
  assert.equal(
    await migrator._getSidebarPath(),
    "/synthetic/Arc/StorableSidebar.json",
  );
  assert.equal((await migrator.getLastUsedDate()).getTime(), 30);
});
