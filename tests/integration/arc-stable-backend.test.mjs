import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import test from "node:test";
import vm from "node:vm";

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
    FirefoxArcProfileMigrator: Backend,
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
    source + "\nglobalThis.Migrator = ArcProfileMigrator;",
    context,
  );
  const migrator = new context.Migrator();
  const profile = { id: "synthetic" };
  const sidebar = { type: "zen-spaces" };
  migrator._getSidebarResource = async (value) => {
    assert.equal(value, profile);
    return sidebar;
  };
  assert.deepEqual(Array.from(await migrator.getResources(profile)), [
    history,
    sidebar,
  ]);
  assert.equal(
    await migrator._getSidebarPath(),
    "/synthetic/Arc/StorableSidebar.json",
  );
  assert.equal((await migrator.getLastUsedDate()).getTime(), 30);
});
