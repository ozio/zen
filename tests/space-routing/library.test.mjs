import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = readFileSync(
  new URL(
    "../../src/zen/library/sections/ZenLibrarySpaceRoutingSection.mjs",
    import.meta.url,
  ),
  "utf8",
);
const html = (strings, ...values) => ({ strings, values });

function templates(value) {
  if (Array.isArray(value)) return value.flatMap(templates);
  return value?.strings ? [value, ...value.values.flatMap(templates)] : [];
}

function click(value, marker, receiver) {
  for (const template of templates(value)) {
    for (let i = 0; i < template.values.length; i++) {
      const prefix = template.strings.slice(0, i + 1).join("");
      if (
        template.strings[i].endsWith("@click=") &&
        prefix.slice(prefix.lastIndexOf("<button")).includes(marker)
      ) {
        template.values[i].call(receiver, { stopPropagation() {} });
        return;
      }
    }
  }
  assert.fail(`Missing actual template button: ${marker}`);
}

function setup() {
  let routeList = [
    {
      id: "a",
      reference: "github.com/Onigo/*",
      matchType: "url-mask",
      openIn: "first-space",
    },
    { id: "b", reference: "github.com", matchType: "contains", openIn: "work" },
  ];
  let saves = 0,
    starts = 0,
    stops = 0;
  const manager = {
    getAllRoutes: () => routeList,
    getDefaultExternalRoute: () => "first-space",
    createNewRoute: () => ({ id: "new" }),
    updateRoute(route) {
      routeList = [...routeList.filter((item) => item.id !== route.id), route];
    },
    saveRoutes() {
      saves++;
    },
    moveRoute(id, offset) {
      const index = routeList.findIndex((route) => route.id === id);
      const next = index + offset;
      if (next < 0 || next >= routeList.length) return false;
      const list = [...routeList];
      [list[index], list[next]] = [list[next], list[index]];
      routeList = list;
      return true;
    },
  };
  const context = vm.createContext({
    html,
    nothing: null,
    repeat: (items, key, render) => items.map(render),
    when: (condition, render) => (condition ? render() : null),
    document: { l10n: { addResourceIds() {} } },
    window: {
      gZenWorkspaces: {
        workspaceHasIcon: () => false,
        getWorkspaces: () => [{ uuid: "work", name: "Work" }],
      },
    },
    ChromeUtils: {
      defineESModuleGetters(lazy) {
        lazy.gZenSpaceRoutingManager = manager;
        lazy.ZenSpaceRoutingAISettings = class {
          async init() {
            starts++;
          }
          destroy() {
            stops++;
          }
        };
      },
    },
    customElements: { define() {} },
    ZenLibrarySearchSection: class {
      searchQuery = "";
      isConnected = true;
      updateComplete = Promise.resolve();
      connectedCallback() {}
      disconnectedCallback() {}
      onShown() {}
      onLibraryOpened() {}
      requestUpdate() {}
    },
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(
    source
      .replace(/^import[\s\S]*?from "[^"]+";\s*/gm, "")
      .replace("export class", "class") +
      "\nglobalThis.section = new ZenLibrarySpaceRoutingSection();",
    context,
  );
  context.section.connectedCallback();
  return {
    section: context.section,
    routes: () => routeList,
    saves: () => saves,
    starts: () => starts,
    stops: () => stops,
  };
}

test("Library edits preserve existing URL-mask routes and the first-Space destination", () => {
  const s = setup();
  s.section.draft = { ...s.routes()[0] };
  click(s.section.renderPanel(), "zen-library-routing-save", s.section);
  assert.equal(s.saves(), 1);
  const saved = s.routes().find((route) => route.id === "a");
  assert.equal(saved.matchType, "url-mask");
  assert.equal(saved.openIn, "first-space");
  assert.equal(saved.reference, "github.com/Onigo/*");
  const footer = templates(s.section.renderFooter());
  assert.ok(
    footer.some((template) => template.values.includes("first-space")),
    "Picker must not reinterpret first-Space as most-recent",
  );
});

test("Library exposes rule priority changes and persists the new order", () => {
  const s = setup();
  const buttons = templates(s.section.renderItems()).filter((template) =>
    template.values.includes("zen-space-routing-move-down"),
  );
  assert.ok(buttons.length);
  const handler = buttons[0].values.find(
    (value) => typeof value === "function",
  );
  handler({ stopPropagation() {} });
  assert.deepEqual(
    s.routes().map((route) => route.id),
    ["b", "a"],
  );
  assert.equal(s.saves(), 1);
});

test("closing or switching the Library section cancels pending AI initialization", async () => {
  const s = setup();
  s.section.onShown();
  s.section.onHidden();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.starts(), 0);
  s.section.onShown();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.starts(), 1);
  s.section.onLibraryOpened();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.starts(), 1, "One shared controller per active section");
  s.section.onLibraryClosing();
  assert.equal(s.stops(), 1);
  s.section.onShown();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(s.starts(), 2);
  s.section.disconnectedCallback();
  assert.equal(s.stops(), 2);
});

test("Library retains a LittleZen manual destination and labels it distinctly from first-Space fallback", () => {
  const s = setup();
  s.section.draft = { ...s.routes()[0], openIn: "little-window" };
  const picker = templates(s.section.renderPanel());
  assert.ok(
    picker.some((template) => template.values.includes("little-window")),
  );
  click(s.section.renderPanel(), "zen-library-routing-save", s.section);
  const saved = s.routes().find((route) => route.id === "a");
  assert.equal(saved.openIn, "little-window");
  assert.ok(
    templates(s.section.renderItems()).some((template) =>
      template.values.includes("library-space-routing-little-window"),
    ),
  );
  assert.ok(
    templates(s.section.renderFooter()).some((template) =>
      template.values.includes("zen-space-routing-first-space"),
    ),
  );
});
