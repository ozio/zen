import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import path from "node:path";
import test from "node:test";
import vm from "node:vm";

const repo = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const mocks = {};
globalThis.ChromeUtils = {
  defineESModuleGetters(target, exports) {
    for (const name of Object.keys(exports)) {
      Object.defineProperty(target, name, {
        get: () => mocks[name],
        configurable: true,
      });
    }
  },
  generateQI: () =>
    function () {
      return this;
    },
};
globalThis.Services = { uuid: { generateUUID: () => `{${randomUUID()}}` } };
globalThis.JSWindowActorParent = class {};
globalThis.JSWindowActorChild = class {};
globalThis.Ci = {
  nsIWebNavigation: { LOAD_FLAGS_NONE: 0, STOP_ALL: 3 },
  nsIWebProgressListener: { STATE_IS_DOCUMENT: 1 },
};

// Import production modules with only Gecko's module resolver replaced. The
// provider/actor implementations, stores, validation and data flow stay intact.
const moduleURLs = new Map();
async function moduleURL(relative) {
  if (moduleURLs.has(relative)) {
    return moduleURLs.get(relative);
  }
  const source = await readFile(path.join(repo, relative), "utf8");
  const imports = [...source.matchAll(/from\s+"([^"]+)"/g)];
  let transformed = source;
  for (const match of imports) {
    const uri = match[1];
    let replacement;
    if (uri === "resource://gre/modules/Timer.sys.mjs") {
      replacement = "node:timers";
    } else if (uri.startsWith("resource:///modules/zen/mcp/")) {
      replacement = await moduleURL(`src/zen/mcp/${uri.split("/").at(-1)}`);
    } else if (uri.startsWith("resource:///actors/ZenMcp")) {
      replacement = await moduleURL(
        `src/zen/mcp/actors/${uri.split("/").at(-1)}`,
      );
    } else {
      throw new Error(`Unmocked Gecko dependency: ${uri}`);
    }
    transformed = transformed.replace(`from "${uri}"`, `from "${replacement}"`);
  }
  const url = `data:text/javascript;base64,${Buffer.from(transformed).toString("base64")}`;
  moduleURLs.set(relative, url);
  return url;
}
const load = async (relative) => import(await moduleURL(relative));
const { SnapshotStore, McpToolError } = await load(
  "src/zen/mcp/ZenMcpUtils.sys.mjs",
);
const { ZenMcpPageTools, findFrame, withDeadline, screenshotClip } = await load(
  "src/zen/mcp/ZenMcpPageTools.sys.mjs",
);
const { ZenMcpDevTools, consoleRecord } = await load(
  "src/zen/mcp/ZenMcpDevTools.sys.mjs",
);
const {
  snapshotDocument,
  takeElement,
  validateAction,
  performAction,
  boundedValue,
} = await load("src/zen/mcp/actors/ZenMcpInteraction.sys.mjs");
const { ZenMcpChild } = await load("src/zen/mcp/actors/ZenMcpChild.sys.mjs");
const { ZenMcpParent } = await load("src/zen/mcp/actors/ZenMcpParent.sys.mjs");

function cspEvaluationFixture() {
  const { tab, top } = tabFixture();
  const fixture = commandsFixture(top);
  const expressions = [],
    values = new Map(),
    releases = [];
  const context = vm.createContext({
    eval() {
      throw new EvalError("call to eval() blocked by CSP");
    },
  });
  let nextActor = 0;
  function front(value) {
    if (value === undefined) return { type: "undefined" };
    if (value === null) return { type: "null" };
    if (typeof value === "bigint")
      return { type: "BigInt", text: String(value) };
    if (typeof value === "symbol")
      return { type: "symbol", name: value.description };
    if (
      typeof value === "number" &&
      (!Number.isFinite(value) || Object.is(value, -0))
    ) {
      return { type: Object.is(value, -0) ? "-0" : String(value) };
    }
    const long = typeof value === "string" && value.length > 10000;
    if (!long && typeof value !== "object" && typeof value !== "function")
      return value;
    const actor = `synthetic-${++nextActor}`;
    values.set(actor, value);
    return {
      getGrip: () =>
        long
          ? {
              type: "longString",
              actor,
              initial: value.slice(0, 1000),
              length: value.length,
            }
          : { type: "object", actor },
      substring: long
        ? async (start, end) => {
            assert.ok(end <= 1000001, "front reads remain bounded");
            return value.substring(start, end);
          }
        : undefined,
      async apply(receiver, args) {
        try {
          const result = value(
            ...args.map((arg) => (arg?.actor ? values.get(arg.actor) : arg)),
          );
          return { value: { return: front(result) } };
        } catch (error) {
          return { value: { throw: front(error) } };
        }
      },
      async release() {
        releases.push(actor);
        values.delete(actor);
      },
    };
  }
  fixture.commands.scriptCommand.execute = async (expression, options) => {
    expressions.push(expression);
    assert.equal(options.innerWindowID, top.currentWindowGlobal.innerWindowId);
    try {
      return { result: front(await vm.runInContext(expression, context)) };
    } catch (error) {
      return { hasException: true, exceptionMessage: String(error) };
    }
  };
  fixture.commands.client.request = async (packet) => {
    assert.fail("Registered fronts must use their own RPC queue");
  };
  const provider = new ZenMcpDevTools(serviceFixture(new Map([["tab", tab]])), {
    factory: () => ({ forTab: async () => fixture.commands }),
  });
  return { provider, top, expressions, releases, values };
}

for (const source of [
  "({answer:42})",
  "Promise.resolve({answer:42})",
  "let answer=41; ({answer:answer+1})",
]) {
  test(`CSP-safe debugger evaluation preserves completion values: ${source}`, async () => {
    const s = cspEvaluationFixture();
    const result = await s.provider.evaluate("tab", s.top, source, {
      id: "csp",
    });
    assert.deepEqual(result, { value: { answer: 42 }, truncated: false });
    assert.equal(s.expressions.filter((value) => value === source).length, 1);
    assert.equal(
      s.values.size,
      0,
      "both result and serializer actors are released",
    );
    assert.equal(s.releases.length, 2);
    await s.provider.destroy();
  });
}

test("CSP-safe evaluation preserves primitive types, cycles and bounded long strings", async () => {
  for (const [source, expected] of [
    ["undefined", { type: "undefined" }],
    ["null", null],
    ["NaN", { type: "number", value: "NaN" }],
    ["Infinity", { type: "number", value: "Infinity" }],
    ["123n", { type: "bigint", value: "123" }],
    ['Symbol("probe")', { type: "symbol", value: "Symbol(probe)" }],
  ]) {
    const s = cspEvaluationFixture();
    assert.deepEqual(
      (await s.provider.evaluate("tab", s.top, source, { id: "csp" })).value,
      expected,
    );
    assert.equal(s.expressions.filter((value) => value === source).length, 1);
    await s.provider.destroy();
  }
  const s = cspEvaluationFixture();
  const cycle = await s.provider.evaluate(
    "tab",
    s.top,
    "(()=>{const v={};v.self=v;return v})()",
    { id: "csp" },
  );
  assert.deepEqual(cycle.value.self, { type: "circular" });
  const long = await s.provider.evaluate("tab", s.top, '"x".repeat(1000020)', {
    id: "csp",
  });
  assert.equal(long.value.length, 1000000);
  assert.equal(long.truncated, true);
  const object = await s.provider.evaluate(
    "tab",
    s.top,
    '({payload:"x".repeat(30000)})',
    { id: "csp" },
  );
  assert.equal(object.value.payload.length, 30000);
  assert.equal(s.values.size, 0);
  await s.provider.destroy();
});

test("CSP evaluation failures do not retry user code or retain remote actors", async () => {
  const s = cspEvaluationFixture();
  const source = 'throw new Error("synthetic failure")';
  const result = await s.provider.evaluate("tab", s.top, source, { id: "csp" });
  assert.match(result.exception, /synthetic failure/);
  assert.equal(s.expressions.filter((value) => value === source).length, 1);
  assert.equal(s.values.size, 0);
  await s.provider.destroy();
});

test("CSP serializer failure releases its thrown value without rerunning user code", async () => {
  const s = cspEvaluationFixture();
  const source =
    'JSON.stringify=()=>{throw Error("serializer failure")}; ({answer:42})';
  await assert.rejects(
    s.provider.evaluate("tab", s.top, source, { id: "csp" }),
    { code: "evaluation_failed" },
  );
  assert.equal(s.expressions.filter((value) => value === source).length, 1);
  assert.equal(s.values.size, 0);
  await s.provider.destroy();
});

function documentFixture() {
  const win = {
    windowGlobalChild: { innerWindowId: 10 },
    Event,
    windowUtils: {
      setHandlingUserInput: () => ({ destruct() {} }),
      dispatchDOMEventViaPresShellForTesting() {},
    },
    innerWidth: 800,
    innerHeight: 600,
    scrollX: 0,
    scrollY: 0,
    getComputedStyle: (element) => ({
      display: element.hidden ? "none" : "block",
      visibility: "visible",
    }),
  };
  const doc = {
    nodeType: 9,
    documentURI: "https://fixture.invalid/",
    title: "Synthetic fixture",
    readyState: "complete",
    defaultView: win,
    children: [],
    nodePrincipal: { origin: "https://fixture.invalid" },
    querySelector(selector) {
      if (selector === "[") {
        throw Object.assign(new Error(), { name: "SyntaxError" });
      }
      return null;
    },
    getElementById(id) {
      return this.children.find((element) => element.id === id) || null;
    },
    createTreeWalker(root, mask) {
      const elements = [];
      const visit = (node) => {
        for (const child of node.children || []) {
          if ((mask & (child.nodeType === 3 ? 4 : 1)) !== 0) {
            elements.push(child);
          }
          visit(child);
        }
      };
      visit(root);
      let index = 0;
      return { nextNode: () => elements[index++] || null };
    },
    elementFromPoint() {
      return doc.body;
    },
  };
  win.document = doc;
  function element(tag, id, attributes = {}) {
    const item = {
      nodeType: 1,
      localName: tag,
      id,
      textContent: attributes.text || "",
      children: [],
      ownerDocument: doc,
      documentGlobal: win,
      isConnected: true,
      disabled: false,
      hidden: false,
      type: attributes.type || "",
      namespaceURI: "http://www.w3.org/1999/xhtml",
      getAttribute: (key) => (key === "id" ? id : (attributes[key] ?? null)),
      setAttribute(key, value) {
        attributes[key] = String(value);
      },
      getRootNode: () => doc,
      getBoundingClientRect: () => ({
        x: 5,
        y: 5,
        left: 5,
        right: 105,
        top: 5,
        bottom: 25,
        width: 100,
        height: 20,
      }),
      matches(selector) {
        return selector.split(",").some((part) => {
          const attr = part.match(/^\[([^=]+)='([^']+)'\]$/);
          return (
            part === tag ||
            part === `#${id}` ||
            part === "*" ||
            (part === ":disabled" && item.disabled) ||
            (part === "a[href]" && tag === "a" && attributes.href) ||
            (attr && attributes[attr[1]] === attr[2])
          );
        });
      },
      querySelectorAll(selector) {
        const found = [];
        const visit = (node) => {
          for (const child of node.children) {
            if (child.matches(selector)) found.push(child);
            visit(child);
          }
        };
        visit(item);
        return found;
      },
      closest: () => null,
      contains: (other) => other === item || item.children.includes(other),
      focus() {
        doc.activeElement = item;
      },
      scrollIntoView() {},
    };
    return item;
  }
  doc.body = element("body", "body");
  doc.children.push(doc.body);
  return { win, doc, element };
}

function tabFixture(id = 1) {
  const tab = new EventTarget();
  tab.linkedPanel = "panel";
  tab.hasAttribute = () => false;
  const top = {
    id,
    children: [],
    parent: null,
    isDiscarded: false,
    currentWindowGlobal: {
      innerWindowId: 10,
      osPid: 40,
      documentURI: { spec: "https://fixture.invalid/" },
    },
  };
  top.top = top;
  tab.linkedBrowser = { browsingContext: top };
  return { tab, top };
}

function serviceFixture(tabs = new Map()) {
  const notifications = [];
  return {
    instanceId: "epoch-1",
    notifications,
    getTab(id) {
      const tab = tabs.get(id);
      if (!tab) {
        throw new McpToolError("missing_tab", "missing");
      }
      return tab;
    },
    assertInstance(args) {
      assert.equal(args.instanceId, this.instanceId);
    },
    notify(kind, payload) {
      notifications.push({ kind, payload });
    },
    state: () => ({ instanceId: "epoch-1" }),
  };
}

test("all page/chrome tools describe inputs, output identifiers and mutation annotations", () => {
  const provider = new ZenMcpPageTools(serviceFixture(), {
    devtools: { cleanup() {}, destroy() {} },
  });
  const tools = provider.getTools();
  assert.equal(tools.length, 13);
  assert.equal(new Set(tools.map((tool) => tool.name)).size, tools.length);
  for (const tool of tools) {
    assert.ok(tool.name.startsWith("zen_"));
    assert.ok(tool.inputSchema.required.includes("instanceId"));
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.outputSchema.required.includes("instanceId"));
  }
  assert.equal(
    tools.find((tool) => tool.name === "zen_javascript").annotations
      .readOnlyHint,
    false,
  );
  assert.match(
    tools.find((tool) => tool.name === "zen_javascript").description,
    /unrestricted system-principal/,
  );
});

test("foreign, discarded, reparented and unloaded frames are rejected before access", () => {
  const { tab, top } = tabFixture();
  const child = { id: 2, parent: top, top, children: [] };
  top.children.push(child);
  assert.equal(findFrame(tab, "2"), child);
  assert.throws(() => findFrame(tab, "3"), { code: "wrong_frame_target" });
  child.top = {};
  assert.throws(() => findFrame(tab, "2"), { code: "wrong_frame_target" });
  child.top = top;
  child.isDiscarded = true;
  assert.throws(() => findFrame(tab, "2"), { code: "wrong_frame_target" });
  const dormant = {
    linkedPanel: "",
    hasAttribute: () => false,
    get linkedBrowser() {
      throw new Error("dormant tab was woken");
    },
  };
  assert.throws(() => findFrame(dormant), { code: "tab_unloaded" });
});

test("frame listing does not read a dormant browser and is paginated without attachment", async () => {
  const dormant = {
    linkedPanel: "",
    hasAttribute: () => false,
    get linkedBrowser() {
      throw new Error("woken");
    },
  };
  const provider = new ZenMcpPageTools(
    serviceFixture(new Map([["tab-1", dormant]])),
    { devtools: { cleanup() {}, destroy() {} } },
  );
  assert.deepEqual(
    await provider.execute(
      "zen_page_frames",
      { instanceId: "epoch-1", tabId: "tab-1" },
      { id: "a" },
    ),
    {
      instanceId: "epoch-1",
      tabId: "tab-1",
      unloaded: true,
      items: [],
      total: 0,
    },
  );
});

test("snapshots are bound to client/document and consumed by one action", () => {
  const { win, doc, element } = documentFixture();
  const button = element("button", "save", { text: "Save" });
  doc.body.children.push(button);
  let now = 1000;
  const store = new SnapshotStore({ now: () => now, id: () => "snapshot" });
  const snapshot = snapshotDocument(win, store, "a", "tab-1", {
    selector: "button",
  });
  const args = { ...snapshot, elementId: "e1" };
  assert.throws(() => takeElement(win, store, "b", "tab-1", args), {
    code: "wrong_snapshot_target",
  });
  assert.equal(takeElement(win, store, "a", "tab-1", args), button);
  assert.throws(() => takeElement(win, store, "a", "tab-1", args), {
    code: "stale_snapshot",
  });
  const fresh = snapshotDocument(win, store, "a", "tab-1", {
    selector: "button",
  });
  now += 30001;
  assert.throws(
    () => takeElement(win, store, "a", "tab-1", { ...fresh, elementId: "e1" }),
    { code: "stale_snapshot" },
  );
  now = 1000;
  const old = snapshotDocument(win, store, "a", "tab-1", {
    selector: "button",
  });
  win.windowGlobalChild.innerWindowId++;
  assert.throws(
    () => takeElement(win, store, "a", "tab-1", { ...old, elementId: "e1" }),
    { code: "stale_document" },
  );
});

test("removed and repurposed elements cannot be acted on through fresh-looking IDs", () => {
  const { win, doc, element } = documentFixture();
  const button = element("button", "save", { text: "Save" });
  doc.body.children.push(button);
  const store = new SnapshotStore();
  const old = snapshotDocument(win, store, "a", "tab", { selector: "button" });
  button.textContent = "Delete all";
  assert.throws(
    () => takeElement(win, store, "a", "tab", { ...old, elementId: "e1" }),
    { code: "changed_element" },
  );
  const second = snapshotDocument(win, store, "a", "tab", {
    selector: "button",
  });
  button.isConnected = false;
  assert.throws(
    () => takeElement(win, store, "a", "tab", { ...second, elementId: "e1" }),
    { code: "stale_element" },
  );
});

test("open shadow roots and zero-rect native menu items remain inspectable", async () => {
  const { win, doc, element } = documentFixture();
  const host = element("div", "shadow-host");
  const inner = element("button", "shadow-button", {
    "aria-label": "Shadow button",
  });
  host.shadowRoot = { nodeType: 11, children: [inner] };
  doc.body.children.push(host);
  const menu = element("menuitem", "menu", { label: "Bookmark" });
  const popup = element("menupopup", "popup");
  popup.state = "open";
  menu.closest = (selector) => (selector === "menupopup" ? popup : null);
  menu.parentElement = popup;
  menu.getBoundingClientRect = () => ({ x: 0, y: 0, width: 0, height: 0 });
  let commands = 0;
  menu.doCommand = () => commands++;
  doc.body.children.push(menu);
  const snapshot = snapshotDocument(
    win,
    new SnapshotStore(),
    "a",
    "window",
    { selector: "button,menuitem" },
    true,
  );
  assert.equal(snapshot.elements.length, 2);
  assert.ok(snapshot.elements.some((item) => item.name === "Shadow button"));
  assert.ok(snapshot.elements.some((item) => item.nativeMenu === true));
  await performAction(win, menu, { action: "click", elementId: "e1" }, true);
  assert.equal(commands, 1);
});

test("invalid action arguments fail before trusted event dispatch", () => {
  assert.throws(() => validateAction({ action: "input", text: 7 }), {
    code: "invalid_text",
  });
  assert.throws(() => validateAction({ action: "scroll", deltaY: Infinity }), {
    code: "invalid_scroll",
  });
  assert.throws(
    () => validateAction({ action: "upload", paths: ["relative/file"] }),
    { code: "invalid_paths" },
  );
  assert.throws(
    () => validateAction({ action: "key", key: "Enter", modifiers: ["super"] }),
    { code: "invalid_modifiers" },
  );
  assert.throws(() => validateAction({ action: "select", values: [] }), {
    code: "invalid_values",
  });
  validateAction({
    action: "upload",
    paths: ["/tmp/fixture.txt", "C:\\fixture.txt"],
  });
});

test("actor fixed commands include scoped storage but never parent authorization", async () => {
  const { win } = documentFixture();
  const values = new Map([
    ["first", "1"],
    ["second", "2"],
  ]);
  win.localStorage = {
    get length() {
      return values.size;
    },
    key: (index) => [...values.keys()][index],
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
  };
  const actor = new ZenMcpChild();
  actor.contentWindow = win;
  actor.browsingContext = { id: 42 };
  actor.manager = { isCurrentGlobal: true, isClosed: false };
  const call = (command, args) =>
    actor.receiveMessage({
      name: "ZenMcp:Query",
      data: { clientId: "a", requestId: randomUUID(), command, args },
    });
  const list = await call("storage", {
    area: "local",
    action: "list",
    limit: 1,
  });
  assert.equal(list.ok, true);
  assert.equal(list.value.origin, "https://fixture.invalid");
  assert.equal(list.value.documentId, "10");
  assert.equal(list.value.nextCursor, "1");
  assert.equal(
    (await call("storage", { area: "local", action: "get", key: "second" }))
      .value.value,
    "2",
  );
  assert.equal(
    (
      await call("storage", {
        area: "local",
        action: "set",
        key: "first",
        value: 4,
      })
    ).error.code,
    "invalid_value",
  );
  assert.equal(
    (await call("executeParent", { source: "privileged" })).error.code,
    "unknown_page_command",
  );
  actor.manager.isCurrentGlobal = false;
  assert.equal((await call("identity", {})).error.code, "stale_document");
  assert.throws(
    () =>
      new ZenMcpParent().receiveMessage({
        name: "evaluate",
        data: { source: "privileged" },
      }),
    /does not accept/,
  );
  actor.didDestroy();
});

test("provider sends only client/target scoped queries and cleanup reaches the actor", async () => {
  const { tab, top } = tabFixture();
  const messages = [];
  top.currentWindowGlobal.getActor = () => ({
    sendQuery: async (name, data) => {
      messages.push({ name, data });
      return {
        ok: true,
        value: { frameId: "1", documentId: "10", text: "Synthetic" },
      };
    },
    sendAsyncMessage: (name, data) => messages.push({ name, data }),
  });
  const provider = new ZenMcpPageTools(
    serviceFixture(new Map([["tab", tab]])),
    { devtools: { cleanup() {}, destroy() {} } },
  );
  const result = await provider.execute(
    "zen_page_text",
    { instanceId: "epoch-1", tabId: "tab" },
    { id: "client-a", name: "A" },
  );
  assert.equal(result.instanceId, "epoch-1");
  assert.equal(result.observed.documentId, "10");
  assert.equal(messages[0].data.clientId, "client-a");
  assert.equal(messages[0].data.command, "text");
  assert.equal("token" in messages[0].data, false);
  provider.cleanup("client-a");
  assert.equal(messages.at(-1).name, "ZenMcp:Cleanup");
  assert.equal(provider.actors.size, 0);
});

test("waiting timeout/cancellation does not retry and removes abort handlers", async () => {
  const controller = new AbortController();
  let cancelled = 0;
  const pending = withDeadline(
    new Promise(() => {}),
    1000,
    controller.signal,
    () => cancelled++,
  );
  controller.abort();
  await assert.rejects(pending, { code: "cancelled" });
  assert.equal(cancelled, 1);
  await assert.rejects(withDeadline(new Promise(() => {}), 1), {
    code: "operation_timeout",
  });
  assert.equal(await withDeadline(Promise.resolve("ready"), 1000), "ready");
});

test("screenshots default to viewport and reject unbounded/outside clips", () => {
  assert.deepEqual(screenshotClip({}, { width: 800, height: 600 }), {
    x: 0,
    y: 0,
    width: 800,
    height: 600,
  });
  assert.throws(
    () =>
      screenshotClip(
        { clip: { x: 0, y: 0, width: Infinity, height: 5 } },
        { width: 800, height: 600 },
      ),
    { code: "invalid_clip" },
  );
  assert.throws(
    () =>
      screenshotClip(
        { clip: { x: 799, y: 0, width: 2, height: 5 } },
        { width: 800, height: 600 },
      ),
    { code: "invalid_clip" },
  );
});

function commandsFixture(top) {
  const watchers = [],
    requests = [];
  let destroyed = 0;
  const commands = {
    descriptorFront: {},
    targetCommand: {
      TYPES: { FRAME: "frame" },
      targetFront: { browsingContextID: top.id },
      async startListening() {},
      getAllTargets() {
        return [this.targetFront];
      },
    },
    resourceCommand: {
      async watchResources(types, callbacks) {
        watchers.push({ types, callbacks });
      },
      unwatchResources(types, callbacks) {
        for (const watcher of watchers) {
          if (watcher.callbacks.onAvailable === callbacks.onAvailable) {
            watcher.types = watcher.types.filter(
              (type) => !types.includes(type),
            );
          }
        }
      },
    },
    client: {
      async request(packet) {
        requests.push(packet);
        return (
          {
            getRequestHeaders: { headers: [{ name: "test", value: "yes" }] },
            getResponseHeaders: {
              headers: [{ name: "content-type", value: "text/plain" }],
            },
            getRequestPostData: { postData: { text: "synthetic post" } },
            getResponseContent: { content: { text: "synthetic response" } },
          }[packet.type] || {}
        );
      },
    },
    scriptCommand: {
      async execute(expression, options) {
        commands.evaluation = { expression, options };
        return { result: 42 };
      },
    },
    async destroy() {
      destroyed++;
    },
  };
  return {
    commands,
    watchers,
    requests,
    get destroyed() {
      return destroyed;
    },
  };
}

test("DevTools lazily attaches independent clients and disconnect releases only their collectors", async () => {
  const { tab, top } = tabFixture();
  const service = serviceFixture(new Map([["tab", tab]]));
  const created = [];
  const provider = new ZenMcpDevTools(service, {
    factory: () => ({
      forTab: async () => {
        const item = commandsFixture(top);
        created.push(item);
        return item.commands;
      },
    }),
  });
  assert.equal(created.length, 0);
  await provider.console({ tabId: "tab", action: "start" }, { id: "a" });
  await provider.console({ tabId: "tab", action: "start" }, { id: "b" });
  assert.equal(created.length, 2);
  assert.equal(
    created[0].commands.descriptorFront.doNotAttachThreadActor,
    true,
  );
  created[0].watchers[0].callbacks.onAvailable([
    {
      resourceType: "console-message",
      message: { timeStamp: 1, arguments: ["synthetic-a"], level: "log" },
    },
  ]);
  assert.equal(
    (await provider.console({ tabId: "tab", action: "read" }, { id: "a" }))
      .items.length,
    1,
  );
  assert.equal(
    (await provider.console({ tabId: "tab", action: "read" }, { id: "b" }))
      .items.length,
    0,
  );
  assert.deepEqual(Object.keys(service.notifications[0].payload).sort(), [
    "clientId",
    "sequence",
    "tabId",
  ]);
  await provider.cleanup("a");
  assert.equal(created[0].destroyed, 1);
  assert.equal(created[0].watchers[0].types.length, 0);
  assert.equal(created[1].destroyed, 0);
  await provider.destroy();
  assert.equal(created[1].destroyed, 1);
  assert.equal(provider.entries.size, 0);
});

test("network details use captured request IDs, real actor headers/bodies, and client isolation", async () => {
  const { tab, top } = tabFixture();
  const fixture = commandsFixture(top);
  const provider = new ZenMcpDevTools(serviceFixture(new Map([["tab", tab]])), {
    factory: () => ({ forTab: async () => fixture.commands }),
  });
  await provider.network({ tabId: "tab", action: "start" }, { id: "a" });
  const callbacks = fixture.watchers[0].callbacks;
  callbacks.onAvailable([
    {
      resourceType: "network-event",
      resourceId: 12,
      actor: "net-actor-12",
      url: "https://fixture.invalid/api",
      method: "POST",
      browsingContextID: 1,
      innerWindowId: 10,
    },
  ]);
  callbacks.onUpdated([
    {
      resource: {
        resourceId: 12,
        url: "https://fixture.invalid/api",
        method: "POST",
        status: 200,
      },
      update: {},
    },
  ]);
  const details = await provider.network(
    { tabId: "tab", action: "details", requestId: "12", includeBodies: true },
    { id: "a" },
  );
  assert.equal(details.request.status, 200);
  assert.equal(details.request.requestBody, "synthetic post");
  assert.equal(details.request.responseBody, "synthetic response");
  assert.equal(details.request.requestHeaders[0].value, "yes");
  assert.ok(fixture.requests.every((request) => request.to === "net-actor-12"));
  assert.equal("actorId" in details.request, false);
  await assert.rejects(
    provider.network(
      { tabId: "tab", action: "details", requestId: "wrong" },
      { id: "a" },
    ),
    { code: "missing_request" },
  );
  await provider.destroy();
});

test("revoke during asynchronous DevTools attachment cannot leave a late collector", async () => {
  const { tab, top } = tabFixture();
  const fixture = commandsFixture(top);
  let attached;
  const provider = new ZenMcpDevTools(serviceFixture(new Map([["tab", tab]])), {
    factory: () => ({
      forTab: () =>
        new Promise((resolve) => {
          attached = resolve;
        }),
    }),
  });
  const pending = provider.console(
    { tabId: "tab", action: "start" },
    { id: "a" },
  );
  await provider.cleanup("a");
  attached(fixture.commands);
  await assert.rejects(pending, { code: "client_disconnected" });
  assert.equal(fixture.destroyed, 1);
  assert.equal(fixture.watchers.length, 0);
  assert.equal(provider.entries.size, 0);
});

test("evaluation uses an explicit same-process ancestor frame, not the selected UI target", async () => {
  const { tab, top } = tabFixture();
  const middle = {
    id: 2,
    parent: top,
    top,
    currentWindowGlobal: { osPid: 40, innerWindowId: 20 },
  };
  const frame = {
    id: 3,
    parent: middle,
    top,
    currentWindowGlobal: { osPid: 40, innerWindowId: 30 },
  };
  const fixture = commandsFixture(top);
  const provider = new ZenMcpDevTools(serviceFixture(new Map([["tab", tab]])), {
    factory: () => ({ forTab: async () => fixture.commands }),
  });
  assert.equal(
    (await provider.evaluate("tab", frame, "40 + 2", { id: "a" })).value,
    42,
  );
  assert.equal(fixture.commands.evaluation.options.innerWindowID, 30);
  assert.equal(
    fixture.commands.evaluation.options.selectedTargetFront.browsingContextID,
    1,
  );
  frame.currentWindowGlobal.osPid = 41;
  await assert.rejects(provider.evaluate("tab", frame, "42", { id: "a" }), {
    code: "target_unavailable",
  });
  await provider.destroy();
});

test("bounded values serialize cycles/bigints safely and cap text/entry growth", () => {
  const cyclic = { value: 1n, text: "abcdefghij" };
  cyclic.self = cyclic;
  const value = boundedValue(cyclic);
  assert.deepEqual(value.value.value, { type: "bigint", value: "1" });
  assert.deepEqual(value.value.self, { type: "circular" });
  assert.equal(boundedValue("123456", { maxChars: 3 }).truncated, true);
  assert.equal(
    boundedValue(
      Array.from({ length: 5000 }, (_, id) => id),
      { maxEntries: 10 },
    ).value.length,
    9,
  );
  assert.deepEqual(
    boundedValue(
      new Proxy(
        {},
        {
          get() {
            throw new Error("inaccessible");
          },
        },
      ),
    ).value,
    { type: "unreadable" },
  );
});

test("trusted double/context click sequences contain actual pointer actions", async () => {
  const { win, doc, element } = documentFixture();
  const button = element("button", "target");
  doc.elementFromPoint = () => button;
  const events = [];
  mocks.event = {
    async synthesizeMouseAtPoint(x, y, options) {
      events.push(options);
    },
  };
  await performAction(win, button, { action: "double_click" });
  assert.deepEqual(
    events.map((event) => event.clickCount),
    [1, 2],
  );
  events.length = 0;
  await performAction(win, button, { action: "context_click" });
  assert.deepEqual(
    events.map((event) => event.type),
    ["mousedown", "contextmenu", "mouseup"],
  );
  assert.ok(events.every((event) => event.button === 2));
});

test("native pointer checks accept the control's shadow child and reject unrelated covers", async () => {
  const { win, doc, element } = documentFixture();
  const button = element("toolbarbutton", "target");
  button.namespaceURI =
    "http://www.mozilla.org/keymaster/gatekeeper/there.is.only.xul";
  const inner = element("toolbarbutton", "inner");
  inner.getRootNode = () => ({ host: button });
  doc.elementFromPoint = () => inner;
  let events = 0;
  mocks.event = {
    async synthesizeMouseAtPoint() {
      events++;
    },
  };
  await performAction(win, button, { action: "click" }, true);
  assert.equal(events, 1);
  const cover = element("div", "cover");
  cover.getRootNode = () => doc;
  doc.elementFromPoint = () => cover;
  await assert.rejects(performAction(win, button, { action: "click" }, true), {
    code: "click_intercepted",
  });
  assert.equal(events, 1);
});

test("navigation cannot report the previous ready document while the new load is starting", async () => {
  const { tab, top } = tabFixture();
  let progress;
  let readOldDocument = 0;
  top.currentWindowGlobal.getActor = () => ({
    async sendQuery() {
      if (top.currentWindowGlobal.innerWindowId === 10) {
        readOldDocument++;
      }
      return {
        ok: true,
        value: {
          documentId: String(top.currentWindowGlobal.innerWindowId),
          readyState: "complete",
        },
      };
    },
    sendAsyncMessage() {},
  });
  tab.linkedBrowser.webProgress = { isLoadingDocument: false };
  tab.linkedBrowser.addProgressListener = (listener) => (progress = listener);
  tab.linkedBrowser.removeProgressListener = () => {};
  tab.linkedBrowser.reloadWithFlags = () => {
    progress.onStateChange({ isTopLevel: true }, null, 1);
    setTimeout(() => {
      top.currentWindowGlobal.innerWindowId = 11;
    }, 10);
  };
  const provider = new ZenMcpPageTools(
    serviceFixture(new Map([["tab", tab]])),
    { devtools: { cleanup() {}, destroy() {} } },
  );
  const result = await provider.execute(
    "zen_page_navigate",
    { instanceId: "epoch-1", tabId: "tab", action: "reload", timeoutMs: 1000 },
    { id: "a" },
  );
  assert.equal(result.documentId, "11");
  assert.equal(readOldDocument, 0);
});

test("revocation during target startListening destroys commands only once", async () => {
  const { tab, top } = tabFixture();
  const fixture = commandsFixture(top);
  let startResolved;
  fixture.commands.targetCommand.startListening = () =>
    new Promise((resolve) => (startResolved = resolve));
  const provider = new ZenMcpDevTools(serviceFixture(new Map([["tab", tab]])), {
    factory: () => ({ forTab: async () => fixture.commands }),
  });
  const pending = provider.console(
    { tabId: "tab", action: "start" },
    { id: "a" },
  );
  await Promise.resolve();
  await provider.cleanup("a");
  startResolved();
  await assert.rejects(pending, { code: "client_disconnected" });
  assert.equal(fixture.destroyed, 1);
});

test("IndexedDB lists stay scoped to frame origin and never create a missing database", async () => {
  const { win } = documentFixture();
  let opens = 0;
  win.indexedDB = {
    async databases() {
      return [
        { name: "one", version: 1 },
        { name: "two", version: 3 },
      ];
    },
    open() {
      opens++;
      throw new Error("Unexpected create");
    },
  };
  const actor = new ZenMcpChild();
  actor.contentWindow = win;
  actor.browsingContext = { id: 1 };
  actor.manager = { isCurrentGlobal: true, isClosed: false };
  const call = (args) =>
    actor.receiveMessage({
      name: "ZenMcp:Query",
      data: {
        clientId: "a",
        requestId: randomUUID(),
        command: "storage",
        args: { area: "indexedDB", ...args },
      },
    });
  const list = await call({ action: "list", limit: 1 });
  assert.equal(list.value.items[0].name, "one");
  assert.equal(list.value.origin, "https://fixture.invalid");
  assert.equal(list.value.nextCursor, "1");
  assert.equal(
    (
      await call({
        action: "get",
        database: "foreign",
        store: "records",
        key: "secret",
      })
    ).error.code,
    "missing_database",
  );
  assert.equal(opens, 0);
  actor.didDestroy();
});

test("an IndexedDB connection opening after a blocked reply is closed immediately", async () => {
  const { win } = documentFixture();
  let request,
    closed = 0;
  win.indexedDB = {
    async databases() {
      return [{ name: "one", version: 1 }];
    },
    open() {
      request = {};
      return request;
    },
  };
  const actor = new ZenMcpChild();
  actor.contentWindow = win;
  actor.browsingContext = { id: 1 };
  actor.manager = { isCurrentGlobal: true, isClosed: false };
  const pending = actor.receiveMessage({
    name: "ZenMcp:Query",
    data: {
      clientId: "a",
      requestId: "blocked",
      command: "storage",
      args: { area: "indexedDB", action: "list", database: "one" },
    },
  });
  await Promise.resolve();
  request.onblocked();
  assert.equal((await pending).error.code, "storage_blocked");
  request.result = {
    close() {
      closed++;
    },
  };
  request.onsuccess();
  assert.equal(closed, 1);
  actor.didDestroy();
});

test("form selection dispatches through privileged PresShell rather than page dispatchEvent", async () => {
  const { win, doc, element } = documentFixture();
  const select = element("select", "choice");
  doc.elementFromPoint = () => select;
  select.options = [
    { value: "one", selected: true },
    { value: "two", selected: false },
  ];
  const events = [];
  win.windowUtils.dispatchDOMEventViaPresShellForTesting = (target, event) =>
    events.push({ target, type: event.type });
  await performAction(win, select, { action: "select", values: ["two"] });
  assert.equal(select.options[0].selected, false);
  assert.equal(select.options[1].selected, true);
  assert.deepEqual(
    events.map((event) => event.type),
    ["input", "change"],
  );
  assert.ok(events.every((event) => event.target === select));
});

function positioned(item, x, y = 30, width = 100, height = 24) {
  item.getBoundingClientRect = () => ({
    x,
    y,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height,
    width,
    height,
  });
  return item;
}

test("offscreen native controls activate through safe label regions, never embedded links", async () => {
  const { win, doc, element } = documentFixture();
  const input = positioned(
    element("input", "agree", { type: "checkbox" }),
    -9999,
  );
  input.checked = false;
  const label = positioned(element("label", "label"), 200);
  label.control = input;
  input.labels = [label];
  const link = element("a", "terms", { href: "/terms" });
  const paint = element("div", "paint");
  paint.parentElement = label;
  link.parentElement = label;
  label.children.push(paint, link);
  doc.elementFromPoint = (x) => (x < 220 ? paint : link);
  let clicks = 0;
  mocks.event = {
    async synthesizeMouseAtPoint(x) {
      assert.ok(x < 220);
      clicks++;
      input.checked = true;
    },
  };
  const result = await performAction(win, input, {
    action: "check",
    checked: true,
    timeoutMs: 256,
  });
  assert.equal(result.activation.via, "label");
  assert.equal(result.verification, "verified");
  assert.equal(clicks, 1);
  assert.equal(
    (await performAction(win, input, { action: "check", checked: true }))
      .verification,
    "already_satisfied",
  );
  assert.equal(clicks, 1);
});

test("default snapshots retain hidden controls with visible labels and expose actionability", () => {
  const { win, doc, element } = documentFixture();
  const input = positioned(
    element("input", "hidden", { type: "checkbox" }),
    -9999,
  );
  input.hidden = true;
  input.checked = false;
  const label = element("label", "visible-label");
  label.control = input;
  input.labels = [label];
  doc.body.children.push(input, label);
  doc.elementFromPoint = () => label;
  const snapshot = snapshotDocument(win, new SnapshotStore(), "a", "tab");
  const row = snapshot.elements.find((item) => item.id === "hidden");
  assert.equal(row.visible, false);
  assert.equal(row.checkable, "checkbox");
  assert.equal(row.actionability.inViewport, false);
  assert.equal(row.actionability.activation, "label");
  assert.equal(
    snapshot.elements.find((item) => item.tag === "label").controlId,
    "hidden",
  );
});

test("check supports ARIA widgets and refuses unchecking radio controls", async () => {
  for (const role of ["checkbox", "switch", "radio"]) {
    const { win, doc, element } = documentFixture();
    const widget = element("div", role, { role, "aria-checked": "false" });
    doc.elementFromPoint = () => widget;
    let clicks = 0;
    mocks.event = {
      async synthesizeMouseAtPoint() {
        clicks++;
        widget.setAttribute("aria-checked", "true");
      },
    };
    const result = await performAction(win, widget, {
      action: "check",
      checked: true,
      timeoutMs: 256,
    });
    assert.equal(result.element.checked, true);
    assert.equal(clicks, 1);
    if (role === "radio") {
      await assert.rejects(
        performAction(win, widget, { action: "check", checked: false }),
        { code: "wrong_control" },
      );
      assert.equal(clicks, 1);
    }
  }
});

test("a controlled widget rejecting input reports mismatch after exactly one activation", async () => {
  const { win, doc, element } = documentFixture();
  const widget = element("div", "controlled", {
    role: "switch",
    "aria-checked": "false",
  });
  doc.elementFromPoint = () => widget;
  let clicks = 0;
  mocks.event = {
    async synthesizeMouseAtPoint() {
      clicks++;
      widget.setAttribute("aria-checked", "true");
      queueMicrotask(() => widget.setAttribute("aria-checked", "false"));
    },
  };
  await assert.rejects(
    performAction(win, widget, {
      action: "check",
      checked: true,
      timeoutMs: 128,
    }),
    { code: "state_mismatch" },
  );
  assert.equal(clicks, 1);
});

test("overlays, inert/ARIA-disabled ancestors and replaced targets never dispatch input", async () => {
  const { win, doc, element } = documentFixture();
  const widget = element("button", "target");
  const cover = element("div", "cover");
  doc.elementFromPoint = () => cover;
  let clicks = 0;
  mocks.event = {
    async synthesizeMouseAtPoint() {
      clicks++;
    },
  };
  await assert.rejects(
    performAction(win, widget, { action: "click", timeoutMs: 64 }),
    { code: "click_intercepted" },
  );
  const parent = element("div", "disabled-parent", { "aria-disabled": "true" });
  widget.parentElement = parent;
  await assert.rejects(performAction(win, widget, { action: "click" }), {
    code: "disabled_element",
  });
  parent.setAttribute("aria-disabled", "false");
  parent.inert = true;
  await assert.rejects(performAction(win, widget, { action: "click" }), {
    code: "disabled_element",
  });
  parent.inert = false;
  doc.elementFromPoint = () => widget;
  setTimeout(() => {
    widget.isConnected = false;
  }, 5);
  await assert.rejects(performAction(win, widget, { action: "click" }), {
    code: "stale_element",
  });
  assert.equal(clicks, 0);
});

test("cancelled preparation cannot emit a late click", async () => {
  const { win, doc, element } = documentFixture();
  const widget = element("button", "target");
  doc.elementFromPoint = () => widget;
  let clicks = 0;
  mocks.event = {
    async synthesizeMouseAtPoint() {
      clicks++;
    },
  };
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 5);
  await assert.rejects(
    performAction(win, widget, { action: "click" }, false, abort.signal),
    { code: "cancelled" },
  );
  assert.equal(clicks, 0);
});

test("input resolves labels and single editable ARIA widgets, then verifies retained values", async () => {
  const { win, doc, element } = documentFixture();
  const input = element("input", "text", { type: "text" });
  input.value = "old";
  const label = element("label", "text-label");
  label.control = input;
  input.labels = [label];
  doc.elementFromPoint = () => input;
  const calls = [];
  mocks.interaction = {
    clearElement(target) {
      calls.push("clear");
      target.value = "";
    },
    async sendKeysToElement(target, text) {
      calls.push("type");
      target.value += text;
    },
  };
  assert.equal(
    (
      await performAction(win, label, {
        action: "input",
        text: "new",
        timeoutMs: 256,
      })
    ).verification,
    "verified",
  );
  assert.equal(input.value, "new");
  const widget = element("div", "combo", { role: "combobox" });
  widget.children.push(input);
  await performAction(win, widget, {
    action: "input",
    text: "value",
    timeoutMs: 256,
  });
  assert.equal(input.value, "value");
  widget.children.push(element("input", "second"));
  await assert.rejects(
    performAction(win, widget, { action: "input", text: "ambiguous" }),
    { code: "ambiguous_control" },
  );
  input.readOnly = true;
  await assert.rejects(
    performAction(win, input, { action: "input", text: "readonly" }),
    { code: "readonly_control" },
  );
  assert.deepEqual(calls, ["clear", "type", "clear", "type"]);
});

test("Gecko interaction failures retain a safe structured cause across the actor boundary", async () => {
  const { win, doc, element } = documentFixture();
  const target = element("button", "target");
  doc.elementFromPoint = () => target;
  doc.body.children.push(target);
  mocks.event = {
    async synthesizeMouseAtPoint() {
      throw Object.assign(new Error("private page contents"), {
        name: "ElementClickInterceptedError",
      });
    },
  };
  const actor = new ZenMcpChild();
  actor.contentWindow = win;
  actor.browsingContext = { id: 42 };
  actor.manager = { isCurrentGlobal: true, isClosed: false };
  const query = (command, args) =>
    actor.receiveMessage({
      name: "ZenMcp:Query",
      data: { clientId: "a", requestId: randomUUID(), command, args },
    });
  const snap = (await query("snapshot", { selector: "button" })).value;
  const result = await query("action", {
    snapshotId: snap.snapshotId,
    documentId: snap.documentId,
    elementId: "e1",
    action: "click",
  });
  assert.equal(result.error.code, "click_intercepted");
  assert.ok(!result.error.message.includes("private"));
  actor.didDestroy();
});

test("console document identity uses Gecko message.innerWindowID and does not guess a different frame", () => {
  const resource = {
    resourceType: "console-message",
    message: { innerWindowID: 50, arguments: ["synthetic"] },
    targetFront: { innerWindowId: 50, browsingContextID: 7 },
  };
  assert.equal(consoleRecord(resource).documentId, "50");
  assert.equal(consoleRecord(resource).frameId, "7");
  resource.message.innerWindowID = 51;
  assert.equal(consoleRecord(resource).documentId, "51");
  assert.equal(consoleRecord(resource).frameId, null);
});

test("browser JavaScript retains its system context across calls and releases it with the client or window", async () => {
  const saved = Object.fromEntries(
    ["Services", "Components", "Cu", "Cr", "Cc", "IOUtils", "PathUtils"].map(
      (name) => [name, globalThis[name]],
    ),
  );
  const principal = { system: true };
  const win = {
    document: { nodePrincipal: { isSystemPrincipal: true } },
    setTimeout,
    clearTimeout,
    eval() {
      throw new Error("call to eval() blocked by CSP");
    },
  };
  Object.defineProperty(win, "window", { get: () => win });
  let released = 0,
    created = 0;
  globalThis.Services = {
    ...Services,
    testValue: 42,
    scriptSecurityManager: { getSystemPrincipal: () => principal },
  };
  globalThis.Cc = {};
  globalThis.IOUtils = {};
  globalThis.PathUtils = {};
  globalThis.Components = {
    results: {},
    utils: {
      Sandbox(actualPrincipal, options) {
        created++;
        assert.equal(actualPrincipal, principal);
        assert.equal(options.sandboxPrototype, win);
        assert.equal(options.wantXrays, false);
        assert.equal(options.freshCompartment, true);
        const sandbox = Object.create(win);
        Object.defineProperty(sandbox, "Components", {
          value: Components,
          configurable: false,
        });
        return sandbox;
      },
      evalInSandbox(source, sandbox) {
        return vm.runInNewContext(source, sandbox);
      },
      nukeSandbox() {
        released++;
      },
    },
  };
  globalThis.Cu = Components.utils;
  globalThis.Cr = Components.results;
  try {
    const service = serviceFixture();
    service.getWindow = (id) => {
      assert.equal(id, "window");
      return win;
    };
    const provider = new ZenMcpPageTools(service, {
      devtools: { cleanup() {}, destroy() {} },
    });
    const result = await provider.execute(
      "zen_javascript",
      {
        instanceId: "epoch-1",
        scope: "browser",
        windowId: "window",
        source:
          "(async()=>{await new Promise(r=>setTimeout(r,1));window.synthetic=Services.testValue;window.syntheticCallback=()=>Services.testValue;return {system:document.nodePrincipal.isSystemPrincipal,value:window.synthetic}})()",
      },
      { id: "client" },
    );
    assert.deepEqual(result.value, { system: true, value: 42 });
    assert.equal(win.synthetic, 42);
    assert.equal(released, 0);
    const callback = await provider.execute(
      "zen_javascript",
      {
        instanceId: "epoch-1",
        scope: "browser",
        windowId: "window",
        source: "window.syntheticCallback()",
      },
      { id: "client" },
    );
    assert.equal(callback.value, 42);
    assert.equal(created, 1);
    const failed = await provider.execute(
      "zen_javascript",
      {
        instanceId: "epoch-1",
        scope: "browser",
        windowId: "window",
        source: "throw new Error('synthetic failure')",
      },
      { id: "client" },
    );
    assert.equal(failed.exception, "synthetic failure");
    assert.equal(released, 0);
    provider.cleanup("client");
    assert.equal(released, 1);
    await provider.execute(
      "zen_javascript",
      {
        instanceId: "epoch-1",
        scope: "browser",
        windowId: "window",
        source: "42",
      },
      { id: "client" },
    );
    assert.equal(created, 2);
    win.closed = true;
    provider.pruneBrowserContexts();
    assert.equal(released, 2);
    provider.destroy();
    assert.equal(released, 2);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  }
});
