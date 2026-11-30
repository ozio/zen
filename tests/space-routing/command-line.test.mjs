import assert from "node:assert/strict";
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
import test from "node:test";
import vm from "node:vm";

// Apply canonical source to pristine Firefox source, never to an already
// imported or hand-edited generated file. An explicit raw source root lets
// merge validation run before import; ordinary runs use the engine's Git base.
const root = fileURLToPath(new URL("../../", import.meta.url));
const target = "browser/components/BrowserContentHandler.sys.mjs";
const temp = mkdtempSync(join(tmpdir(), "zen-cli-"));
let source;
try {
  mkdirSync(join(temp, dirname(target)), { recursive: true });
  const pristineRoot = process.env.ZEN_TEST_GECKO_SOURCE_ROOT;
  const pristineSource = pristineRoot
    ? readFileSync(join(pristineRoot, target))
    : execFileSync("git", ["show", `HEAD:${target}`], {
        cwd: join(root, "engine"),
      });
  writeFileSync(join(temp, target), pristineSource);
  execFileSync("git", ["apply", "--"], {
    cwd: temp,
    input: readFileSync(
      join(root, "src/browser/components/BrowserContentHandler-sys-mjs.patch"),
    ),
  });
  source = readFileSync(join(temp, target), "utf8");
} finally {
  rmSync(temp, { recursive: true, force: true });
}
const flags = {
  OPEN_DEFAULTWINDOW: 0,
  OPEN_NEWTAB: 3,
  OPEN_NEWTAB_BACKGROUND: 5,
  OPEN_EXTERNAL: 1,
  OPEN_FORCE_ALLOW_DATA_URI: 2,
};
const uri = (spec) => ({
  spec,
  schemeIs: (scheme) => spec.startsWith(`${scheme}:`),
});
const start = source.indexOf("function handURIToExistingBrowser(");
assert.ok(start > 0);
const nativeOpen = source.slice(start, source.indexOf("\n}\n", start) + 2);

for (const where of [flags.OPEN_DEFAULTWINDOW, flags.OPEN_NEWTAB_BACKGROUND]) {
  test(`async routing preserves native external-open destination ${where}`, () => {
    const native = [],
      queued = [];
    const win = {
      browserDOMWindow: { openURI: (...args) => native.push(args) },
    };
    const cmdLine = {};
    const spaces = new WeakMap([[cmdLine, "Work"]]);
    const context = vm.createContext({
      shouldLoadURI: () => true,
      Ci: { nsIBrowserDOMWindow: flags },
      zenCommandLineWorkspaces: spaces,
      console,
      lazy: {
        PrivateBrowsingUtils: { permanentPrivateBrowsing: false },
        BrowserWindowTracker: { getTopWindow: () => win },
        gZenSpaceRoutingManager: {
          takesExternalUrisWithoutWindow: true,
          openExternalURI(...args) {
            queued.push(args);
            return Promise.resolve();
          },
        },
      },
    });
    vm.runInContext(
      `${nativeOpen}\nthis.open = handURIToExistingBrowser;`,
      context,
    );
    const principal = {};
    context.open(
      uri("https://example.com/route"),
      where,
      cmdLine,
      false,
      principal,
    );
    assert.equal(
      native.length,
      0,
      "No load may happen before routing resolves its container",
    );
    assert.equal(queued.length, 1);
    assert.equal(queued[0][3], "Work");
    assert.equal(
      queued[0][4].allowLittleWindow,
      where !== flags.OPEN_NEWTAB_BACKGROUND,
    );
    assert.equal(queued[0][4].triggeringPrincipal, principal);
    queued[0][2](win, true);
    assert.equal(native.length, 1);
    assert.equal(
      native[0][2],
      where === flags.OPEN_NEWTAB_BACKGROUND ? where : flags.OPEN_NEWTAB,
    );
    assert.equal(native[0][4], principal);
  });
}

const defaultStart = source.indexOf("  handle: function dch_handle(cmdLine) {");
assert.ok(defaultStart > 0);
const defaultHandler = source
  .slice(defaultStart, source.indexOf("\n  },", defaultStart) + 4)
  .replace(/^  handle: /, "");
for (const state of [0, 1]) {
  test(`cold/running batch carries every URI principal and background destination (state=${state})`, () => {
    const calls = [];
    const values = new Map([
      ["url", ["https://example.com/one"]],
      ["url-background", ["https://example.com/two"]],
    ]);
    const cmdLine = {
      state,
      length: 0,
      preventDefault: false,
      findFlag(name) {
        return values.get(name)?.length ? 0 : -1;
      },
      handleFlagWithParam(name) {
        return values.get(name)?.shift() ?? null;
      },
    };
    const context = vm.createContext({
      AppConstants: { platform: "linux" },
      Ci: {
        nsIBrowserDOMWindow: flags,
        nsICommandLine: { STATE_INITIAL_LAUNCH: 0 },
      },
      Services: { startup: { wasSilentlyStarted: false } },
      resolveURIInternal: (_, spec) => ({ uri: uri(spec), principal: spec }),
      shouldLoadURI: () => true,
      handURIToExistingBrowser: (...args) => calls.push(args),
      console,
    });
    const handler = vm.runInContext(`(${defaultHandler})`, context);
    handler.call({ handleNotification: () => false }, cmdLine);
    assert.equal(calls.length, 2);
    assert.deepEqual(
      calls.map((call) => [call[0].spec, call[1], call[4]]),
      [
        [
          "https://example.com/one",
          flags.OPEN_DEFAULTWINDOW,
          "https://example.com/one",
        ],
        [
          "https://example.com/two",
          flags.OPEN_NEWTAB_BACKGROUND,
          "https://example.com/two",
        ],
      ],
    );
    assert.equal(cmdLine.preventDefault, true);
  });
}

test("--space with --url-background records its target without selecting or focusing", () => {
  const at = source.indexOf(
    '    try {\n      let zenWorkspaceParam = cmdLine.handleFlagWithParam("space", false);',
  );
  assert.ok(at > 0);
  const part = source.slice(at, source.indexOf("\n    var searchParam", at));
  const calls = [];
  const cmdLine = {
    length: 1,
    handleFlagWithParam: () => "Work",
    findFlag: (name) => (name === "url-background" ? 0 : -1),
  };
  const spaces = new WeakMap();
  vm.runInNewContext(`(() => { ${part} })()`, {
    cmdLine,
    zenCommandLineWorkspaces: spaces,
    lazy: {
      BrowserWindowTracker: {
        getTopWindow: () => {
          calls.push("window lookup");
        },
      },
    },
    Services: {
      prefs: { setStringPref: () => calls.push("startup preference") },
    },
    console,
  });
  assert.equal(spaces.get(cmdLine), "Work");
  assert.deepEqual(calls, []);
});
