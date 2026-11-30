// Execute the canonical Firefox patch, with native window creation/swap mocked.
import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const target = "browser/components/tabbrowser/Tabbrowser.sys.mjs";
const temp = mkdtempSync(join(tmpdir(), "zen-adoption-"));
let source;
try {
  mkdirSync(join(temp, dirname(target)), { recursive: true });
  // Pre-import candidates may use an explicitly supplied pristine release
  // tree. Normal post-import runs keep reading the engine's unpatched Git base.
  writeFileSync(
    join(temp, target),
    process.env.ZEN_TEST_GECKO_SOURCE_ROOT
      ? readFileSync(join(process.env.ZEN_TEST_GECKO_SOURCE_ROOT, target))
      : execFileSync("git", ["show", `HEAD:${target}`], {
          cwd: join(root, "engine"),
        }),
  );
  execFileSync("git", ["apply", "--"], {
    cwd: temp,
    input: readFileSync(
      join(root, "src/browser/components/tabbrowser/Tabbrowser-sys-mjs.patch"),
    ),
  });
  source = readFileSync(join(temp, target), "utf8");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
const begin = source.indexOf("  adoptTab(aTab,");
assert.ok(begin > 0);
const method = source.slice(begin, source.indexOf("\n  /**", begin));

for (const container of [0, 6]) {
  for (const loaded of [false, true]) {
    test(`adoption preserves container ${container} in an active container Space (loaded=${loaded})`, () => {
      const calls = {};
      const { adoptTab } = vm.runInNewContext(`({${method}})`, {
        Tabbrowser: { isTab: () => false },
      });
      const selected = {};
      const browser = {
        selectedTab: selected,
        tabs: [],
        pinnedTabCount: 0,
        documentGlobal: {
          gZenWorkspaces: {
            currentWindowIsSyncing: false,
            adoptTabIntoSpace(tab, space) {
              calls.destination = space;
            },
          },
        },
        addWebTab(url, params) {
          calls.params = params;
          // An omitted container legitimately inherits the active Space's 6.
          // Adoption must explicitly carry zero rather than take that default.
          return { userContextId: params.userContextId ?? 6 };
        },
        swapBrowsersAndCloseOther(tab, original, closeOther, closeWindow) {
          calls.swap = { original, closeOther, closeWindow };
          return true;
        },
      };
      const original = {
        documentGlobal: { gZenWorkspaces: { currentWindowIsSyncing: false } },
        linkedBrowser: {
          remoteType: "web",
          browsingContext: { group: { id: 1 } },
        },
        linkedPanel: loaded ? "panel" : null,
        container: { tabDragAndDrop: { finishAnimateTabMove() {} } },
        userContextId: container,
        hasAttribute: (name) => name === "usercontextid" && container !== 0,
        getAttribute: (name) =>
          name === "usercontextid" && container !== 0 ? String(container) : "",
      };
      const adopted = adoptTab.call(browser, original, {
        tabIndex: 0,
        selectTab: false,
        spaceId: "alpha",
        closeWindowWithLastTab: false,
      });
      assert.equal(Number(adopted.userContextId), container);
      assert.equal(calls.params.createLazyBrowser, !loaded);
      assert.equal(calls.destination, "alpha");
      assert.equal(calls.swap.original, original);
      assert.equal(calls.swap.closeOther, true);
      assert.equal(calls.swap.closeWindow, false);
      assert.equal(browser.selectedTab, selected);
    });
  }
}
