// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import { Buffer } from "node:buffer";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Worker as NodeWorker } from "node:worker_threads";
import test from "node:test";

const load = (moduleName) =>
  readFile(new URL(`../../src/zen/mcp/${moduleName}`, import.meta.url), "utf8");
const dataURL = (text) =>
  `data:text/javascript;base64,${Buffer.from(text).toString("base64")}`;
const urls = {};
globalThis.ChromeUtils = {
  defineESModuleGetters() {},
  generateQI: () =>
    function () {
      return this;
    },
};
globalThis.Ci = {
  nsIWebProgressListener: { LOCATION_CHANGE_SAME_DOCUMENT: 1 },
  nsIChannel: {},
};
globalThis.Services = {
  uuid: { generateUUID: () => `{${randomUUID()}}` },
  io: { newURI: (spec) => ({ spec }) },
  prefs: { getStringPref: () => "" },
  scriptSecurityManager: { getSystemPrincipal: () => ({ system: true }) },
};
for (const moduleName of [
  "ZenMcpUtils",
  "ZenMcpSearchAdapters",
  "ZenMcpSearchWorker",
]) {
  urls[moduleName] = dataURL(await load(`${moduleName}.sys.mjs`));
}
urls.ZenMcpSearchSettings = dataURL(
  (await load("ZenMcpSearchSettings.sys.mjs")).replace(
    "resource:///modules/zen/mcp/ZenMcpSearchAdapters.sys.mjs",
    urls.ZenMcpSearchAdapters,
  ),
);
urls.ZenMcpTabQuery = dataURL(
  (await load("ZenMcpTabQuery.sys.mjs")).replace(
    "resource:///modules/zen/mcp/ZenMcpUtils.sys.mjs",
    urls.ZenMcpUtils,
  ),
);
urls.ZenMcpLambdaWorker = dataURL(
  (await load("ZenMcpLambdaWorker.sys.mjs")).replace(
    "./ZenMcpTabQuery.sys.mjs",
    urls.ZenMcpTabQuery,
  ),
);
let source = await load("ZenMcpSearchTools.sys.mjs");
for (const [moduleName, url] of Object.entries(urls)) {
  source = source.replaceAll(
    `resource:///modules/zen/mcp/${moduleName}.sys.mjs`,
    url,
  );
}
source = source.replace("resource://gre/modules/Timer.sys.mjs", "node:timers");
const { ZenMcpSearchTools } = await import(dataURL(source));
const { validateTransformSource } = await import(urls.ZenMcpSearchWorker);
const { BUILTIN_SEARCH_ADAPTERS } = await import(urls.ZenMcpSearchAdapters);
const client = { id: "search-client" };
const identity = { instanceId: "epoch" };
const arrowTree = () => ({
  type: "Program",
  body: [
    {
      type: "ExpressionStatement",
      expression: {
        type: "ArrowFunctionExpression",
        body: { type: "Identifier", name: "rows" },
      },
    },
  ],
});

function harness(options = {}) {
  let serial = 0,
    revision = 1;
  const tabs = new Map(),
    removed = [],
    calls = [];
  const win = {
    gBrowser: {
      tabContainer: new EventTarget(),
      selectedTab: { unrelated: true },
      removeTab(tab) {
        tabs.delete(tab.id);
        removed.push(tab);
      },
    },
  };
  const state = {
    items: [
      {
        title: "Cable",
        url: "https://www.amazon.co.jp/dp/B000000001",
        priceText: "¥1,200",
      },
    ],
    state: "ready",
    pagination: {
      currentPage: null,
      totalPages: null,
      totalResults: null,
      next: {
        href: "https://www.amazon.co.jp/s?k=cable&page=2",
        selector: ".next",
      },
      previous: null,
      pages: [],
    },
    ...options.state,
  };
  const service = {
    instanceId: "epoch",
    windowId: () => "window",
    getTab(id) {
      const tab = tabs.get(id);
      if (!tab) {
        throw new Error("closed");
      }
      return tab;
    },
    browserTools: {
      async tabAction(args) {
        assert.equal(args.select, false);
        assert.equal(args.url, "about:blank");
        const tab = {
          id: `tab-${++serial}`,
          ownerGlobal: win,
          getAttribute: (key) =>
            ({ usercontextid: "3", "zen-workspace-id": "space" })[key] ?? "",
          hasAttribute: () => false,
        };
        if (options.ownerAPI === "documentGlobal") {
          tab.documentGlobal = win;
          delete tab.ownerGlobal;
        }
        tab.linkedBrowser = {
          ...(options.rendering
            ? { docShellIsActive: false, renderLayers: false }
            : {}),
          currentURI: { spec: "about:blank" },
          loadURI(uri, config) {
            this.currentURI = options.redirect
              ? { spec: options.redirect }
              : uri;
            if (options.redirect) {
              this.listener?.onLocationChange(
                { isTopLevel: true },
                {
                  QueryInterface: () => ({
                    originalURI: { spec: options.redirectOriginal ?? uri.spec },
                  }),
                },
                this.currentURI,
                0,
              );
            }
            calls.push({ load: uri.spec, config });
          },
        };
        if (options.redirect) {
          tab.linkedBrowser.addProgressListener = (listener) => {
            tab.linkedBrowser.listener = listener;
          };
          tab.linkedBrowser.removeProgressListener = () => {
            tab.linkedBrowser.listener = null;
          };
        }
        tabs.set(tab.id, tab);
        return {
          tab: {
            tabId: tab.id,
            windowId: "window",
            containerId: 3,
            spaceId: "space",
          },
        };
      },
    },
    pageTools: {
      async query(id, frame, command, _args) {
        assert.equal(command, "searchSnapshot");
        options.onCollect?.(state, _args, tabs.get(id).linkedBrowser);
        const offset = options.pagedWindow ? (_args.offset ?? 0) : 0;
        const items = options.pagedWindow
          ? state.items.slice(offset, offset + 100)
          : state.items;
        return {
          documentId: options.sameDocument ? "same-doc" : `doc-${revision}`,
          signature: `signature-${revision}${options.pagedWindow ? `-${offset}` : ""}`,
          url: tabs.get(id).linkedBrowser.currentURI.spec,
          items: structuredClone(items),
          ...(options.pagedWindow
            ? {
                offset,
                matchedRows: state.items.length,
                nextOffset: offset + items.length,
                hasMoreRows: state.items.length > offset + items.length,
                truncated: state.items.length > offset + items.length,
              }
            : {}),
          state: state.state,
          pagination: structuredClone(state.pagination),
        };
      },
      async execute(toolName, args) {
        calls.push({ name: toolName, args });
        if (toolName === "zen_page_navigate") {
          tabs.get(args.tabId).linkedBrowser.currentURI.spec = args.url;
          revision++;
          state.pagination.currentPage = 2;
          state.pagination.previous = {
            href: "https://www.amazon.co.jp/s?k=cable",
            selector: ".previous",
          };
          if (options.navigationReadError) {
            throw Object.assign(
              new Error("Document changed after navigation"),
              { code: options.navigationReadError },
            );
          }
        } else if (toolName === "zen_page_snapshot") {
          return {
            documentId: options.sameDocument ? "same-doc" : `doc-${revision}`,
            snapshotId: "fresh",
            elements: [{ elementId: "next" }],
          };
        } else if (toolName === "zen_page_action") {
          options.onClick?.(state);
          if (!options.unchangedClick) {
            revision++;
          }
          if (options.actionReadError) {
            throw Object.assign(
              new Error("Control changed during preparation"),
              {
                code: options.actionReadError,
              },
            );
          }
        }
        return {};
      },
    },
  };
  const engines = [
    {
      id: "amazon",
      name: "Amazon",
      aliases: ["am"],
      getSubmission: (query) => ({
        uri: {
          spec: `https://www.amazon.co.jp/s?k=${encodeURIComponent(query)}`,
        },
        postData: options.postData ?? null,
      }),
    },
    {
      id: "unsupported",
      name: "Unsupported",
      getSubmission: () => ({ uri: { spec: "https://example.com/search" } }),
    },
  ];
  let clock = Date.now();
  const provider = new ZenMcpSearchTools(service, {
    searchService: { getVisibleEngines: async () => engines },
    settings: { get: async (id) => options.override?.[id] ?? null },
    now: () => (options.clock ? options.clock() : (clock += 10)),
    pollInterval: 1,
    settleMs: 1,
    ...options.provider,
  });
  const start = (extra) =>
    provider.execute(
      "zen_search",
      {
        ...identity,
        action: "start",
        windowId: "window",
        engineId: "amazon",
        query: "ケーブル & cable",
        ...extra,
      },
      client,
    );
  const call = (action, searchId, extra) =>
    provider.execute(
      "zen_search",
      { ...identity, action, searchId, ...extra },
      client,
    );
  return {
    provider,
    service,
    tabs,
    removed,
    calls,
    win,
    state,
    start,
    call,
    bump: () => revision++,
  };
}
const errorData = (value) => value.structuredContent?.error;

test("engine discovery distinguishes unsupported entries from enabled adapters", async () => {
  const h = harness();
  const list = await h.provider.execute("zen_search_engines", identity, client);
  assert.equal(list.items[0].adapterId, "amazon-jp");
  assert.equal(list.items[0].enabled, true);
  assert.equal(list.items[1].supported, false);
  assert.equal(h.tabs.size, 0);
});

test("real engine submission, POST stream and container survive without focus changes; explicit close releases only owned tab", async () => {
  const stream = { post: true };
  const h = harness({ postData: stream });
  const selected = h.win.gBrowser.selectedTab;
  const result = await h.start();
  assert.equal(result.status, "ready");
  assert.equal(result.items[0].price.amount, 1200);
  assert.equal(result.pagination.totalPages, null);
  assert.equal(h.calls[0].config.postData, stream);
  assert.equal(h.calls[0].config.triggeringPrincipal.system, true);
  assert.equal(
    Number(h.tabs.values().next().value.getAttribute("usercontextid")),
    3,
  );
  assert.match(h.calls[0].load, /%E3%82%B1/);
  assert.equal(h.win.gBrowser.selectedTab, selected);
  const closeResult = await h.call("close", result.searchId);
  assert.equal(closeResult.closed, true);
  assert.equal(h.removed.length, 1);
  assert.equal(h.tabs.size, 0);
});

test("next follows observed URL once; page navigation uses only discovered or visited links", async () => {
  const h = harness();
  const first = await h.start();
  const denied = await h.call("page", first.searchId, { page: 20 });
  assert.equal(errorData(denied).code, "search_page_unavailable");
  assert.equal(h.calls.filter((x) => x.name === "zen_page_navigate").length, 0);
  const next = await h.call("next", first.searchId);
  assert.equal(next.pagination.currentPage, 2);
  assert.equal(h.calls.filter((x) => x.name === "zen_page_navigate").length, 1);
  const back = await h.call("page", first.searchId, { page: 1 });
  assert.equal(back.status, "ready");
  assert.equal(h.calls.filter((x) => x.name === "zen_page_navigate").length, 2);
  h.provider.destroy();
});

test("client ownership, changed documents and user navigation fail without touching unrelated tabs", async () => {
  const h = harness();
  const first = await h.start();
  const other = await h.provider.execute(
    "zen_search",
    { ...identity, action: "close", searchId: first.searchId },
    { id: "other" },
  );
  assert.equal(errorData(other).code, "search_session_expired");
  assert.equal(h.tabs.size, 1);
  h.bump();
  assert.equal(
    errorData(await h.call("next", first.searchId)).code,
    "search_target_changed",
  );
  h.tabs.values().next().value.linkedBrowser.currentURI.spec =
    "https://example.org/user-work";
  h.provider.cleanup(client.id);
  assert.equal(h.tabs.size, 1);
  assert.equal(h.provider.sessions.size, 0);
});

test("semantic empty, broken, challenge, login and timeout remain distinct MCP outcomes", async () => {
  for (const [state, code] of [
    ["empty", null],
    ["broken", "search_adapter_broken"],
    ["challenge", "search_challenge"],
    ["login", "search_login_required"],
    ["loading", "search_timeout"],
  ]) {
    const h = harness({ state: { state, items: [] } });
    const result = await h.start({ timeoutMs: 1000 });
    if (!code) {
      assert.equal(result.status, "empty");
      assert.deepEqual(result.items, []);
    } else {
      assert.equal(result.isError, true);
      assert.equal(errorData(result).code, code);
      assert.ok(result.structuredContent.searchId);
    }
    h.provider.destroy();
  }
});

test("button pagination uses a fresh snapshot and does not repeat an unchanged/uncertain click", async () => {
  const h = harness({
    unchangedClick: true,
    state: {
      pagination: {
        next: { selector: "#more" },
        pages: [],
        currentPage: null,
        totalPages: null,
      },
    },
  });
  const first = await h.start();
  const result = await h.call("next", first.searchId, { timeoutMs: 1000 });
  assert.equal(errorData(result).code, "search_timeout");
  assert.equal(h.calls.filter((x) => x.name === "zen_page_action").length, 1);
  assert.equal(
    errorData(await h.call("next", first.searchId)).code,
    "search_target_changed",
  );
  assert.equal(h.calls.filter((x) => x.name === "zen_page_action").length, 1);
  h.provider.destroy();
});

test("expiry and explicit keepTab preserve user-owned work, while disconnect releases unchanged searches", async () => {
  let clock = 1000;
  const h = harness({
    clock: () => ++clock,
    provider: { sessionTTL: 100, settleMs: 0 },
  });
  const first = await h.start();
  clock += 500;
  h.provider.prune();
  assert.equal(h.tabs.size, 0);
  assert.equal(
    errorData(await h.call("next", first.searchId)).code,
    "search_session_expired",
  );
  await h.start({ keepTab: true });
  h.provider.cleanup(client.id);
  assert.equal(h.tabs.size, 1);
  await h.start();
  h.provider.cleanup(client.id);
  assert.equal(h.tabs.size, 1);
});

test("cancellation removes its owned background tab and ends collection", async () => {
  const controller = new AbortController();
  const h = harness({
    state: { state: "loading" },
    onCollect: () => controller.abort(),
  });
  await assert.rejects(
    h.provider.execute(
      "zen_search",
      { ...identity, windowId: "window", engineId: "amazon", query: "test" },
      client,
      controller.signal,
    ),
    { code: "cancelled" },
  );
  assert.equal(h.tabs.size, 0);
  assert.equal(h.provider.sessions.size, 0);
});

test("AST validation rejects SpiderMonkey CallImport, standard ImportExpression, async and source breakout", () => {
  assert.equal(
    validateTransformSource("rows => rows", arrowTree),
    "rows => rows",
  );
  for (const type of [
    "CallImport",
    "ImportExpression",
    "ImportDeclaration",
    "MetaProperty",
  ]) {
    const tree = arrowTree();
    tree.body[0].expression.body = { type };
    assert.throws(
      () => validateTransformSource("rows => rows", () => tree),
      /cannot import/,
    );
  }
  const asyncTree = arrowTree();
  asyncTree.body[0].expression.async = true;
  assert.throws(
    () => validateTransformSource("async rows => rows", () => asyncTree),
    /synchronous/,
  );
  const breakout = arrowTree();
  breakout.body.push({ type: "ExpressionStatement" });
  assert.throws(
    () => validateTransformSource("rows => rows", () => breakout),
    /one synchronous/,
  );
});

function realWorker(workerSource) {
  for (const [moduleName, url] of Object.entries(urls)) {
    workerSource = workerSource.replaceAll(
      `resource:///modules/zen/mcp/${moduleName}.sys.mjs`,
      url,
    );
  }
  const worker = new NodeWorker(
    `
    const {parentPort}=require('node:worker_threads');
    const handlers=[]; const pending=[]; let ready=false;
    globalThis.postMessage=data=>parentPort.postMessage(data);
    globalThis.addEventListener=(name,fn)=>handlers.push(fn);
    parentPort.on('message',data=>ready?handlers.forEach(fn=>fn({data})):pending.push(data));
    import(${JSON.stringify(dataURL(workerSource))}).then(()=>{ready=true;pending.forEach(data=>handlers.forEach(fn=>fn({data})));});
  `,
    { eval: true },
  );
  const api = {
    onmessage: null,
    onerror: null,
    postMessage: (data) => worker.postMessage(data),
    terminate: () => void worker.terminate(),
  };
  worker.on("message", (data) => api.onmessage?.({ data }));
  worker.on("error", (error) => api.onerror?.(error));
  return api;
}

test("actual disposable worker transforms frozen data without network, storage, process or constructor compilation", async () => {
  const h = harness({
    provider: {
      createWorker: realWorker,
      parse: arrowTree,
      workerTimeout: 2000,
    },
  });
  const rows = await h.provider.transform(
    [{ title: "test", url: "https://example.org" }],
    `rows => {
    if(typeof fetch!=='undefined'||typeof XMLHttpRequest!=='undefined'||typeof WebSocket!=='undefined'||typeof indexedDB!=='undefined'||typeof process!=='undefined'||typeof ctypes!=='undefined'||typeof Function!=='undefined'||typeof ({}).constructor.constructor!=='undefined') throw Error('capability');
    return rows.map(row=>({...row,title:row.title+' transformed'}));
  }`,
  );
  assert.equal(rows[0].title, "test transformed");
  assert.equal(h.provider.workers.size, 0);
});

test("infinite transform terminates the real worker; invalid results fail with repairable adapter error", async () => {
  const h = harness({
    provider: {
      createWorker: realWorker,
      parse: arrowTree,
      workerTimeout: 100,
    },
  });
  await assert.rejects(h.provider.transform([], "rows=>{while(true){}}"), {
    code: "search_adapter_broken",
  });
  assert.equal(h.provider.workers.size, 0);
  await assert.rejects(h.provider.transform([], "rows=>42"), {
    code: "search_adapter_broken",
  });
  h.provider.destroy();
});

test("unsupported and disabled adapters never open a browser tab", async () => {
  const h = harness({ override: { amazon: { enabled: false } } });
  assert.equal(errorData(await h.start()).code, "search_adapter_unsupported");
  assert.equal(
    errorData(await h.start({ engineId: "unsupported" })).code,
    "search_adapter_unsupported",
  );
  assert.equal(h.tabs.size, 0);
  assert.ok(BUILTIN_SEARCH_ADAPTERS.length >= 5);
});

test("append pagination returns fresh deduplicated records, leaves unknown page count unknown and does not fabricate numbered links", async () => {
  const h = harness({
    sameDocument: true,
    state: {
      pagination: {
        mode: "append",
        next: { selector: "#more" },
        pages: [],
        currentPage: null,
        totalPages: null,
      },
    },
    onClick: (state) =>
      state.items.push({
        title: "Added cable",
        url: "https://www.amazon.co.jp/dp/B000000002",
      }),
  });
  const first = await h.start();
  const next = await h.call("next", first.searchId);
  assert.equal(next.items.length, 1);
  assert.equal(next.items[0].title, "Added cable");
  assert.equal(next.pagination.currentPage, null);
  assert.equal(next.pagination.totalPages, null);
  assert.equal(next.pagination.batchNumber, 2);
  assert.equal(
    errorData(await h.call("page", first.searchId, { page: 1 })).code,
    "search_page_unavailable",
  );
  h.provider.destroy();
});

test("a foreign client receives no session metadata, and a changed user URL stays preserved after an error response", async () => {
  const h = harness();
  const first = await h.start();
  const denied = await h.provider.execute(
    "zen_search",
    { ...identity, action: "next", searchId: first.searchId },
    { id: "foreign" },
  );
  assert.equal(denied.structuredContent.searchId, undefined);
  assert.equal(denied.structuredContent.pageUrl, undefined);
  h.tabs.values().next().value.linkedBrowser.currentURI.spec =
    "https://example.org/user-work";
  const changed = await h.call("next", first.searchId);
  assert.equal(errorData(changed).code, "search_target_changed");
  h.provider.cleanup(client.id);
  assert.equal(h.tabs.size, 1);
  assert.equal(h.removed.length, 0);
});

test("matched cards without usable extracted title and URL are adapter failure rather than empty success", async () => {
  const h = harness({ state: { items: [{ title: "missing URL" }] } });
  const result = await h.start();
  assert.equal(errorData(result).code, "search_adapter_broken");
  assert.equal(errorData(result).repairable, true);
  h.provider.destroy();
});

test("a pager-only SPA update cannot return old cards as the next page", async () => {
  const h = harness({
    sameDocument: true,
    state: {
      pagination: { next: { selector: "#next" }, pages: [], currentPage: 1 },
    },
    onClick: (state) => {
      state.pagination.currentPage = 2;
    },
  });
  const first = await h.start();
  const result = await h.call("next", first.searchId, { timeoutMs: 1000 });
  assert.equal(errorData(result).code, "search_timeout");
  assert.equal(
    h.calls.filter((item) => item.name === "zen_page_action").length,
    1,
  );
  h.provider.destroy();
});

test("trailing line comments compile with the same wrapper validated by the parser", async () => {
  const h = harness({
    provider: {
      createWorker: realWorker,
      parse: arrowTree,
      workerTimeout: 2000,
    },
  });
  const rows = await h.provider.transform(
    [{ title: "kept" }],
    "rows => rows // explanation",
  );
  assert.equal(rows[0].title, "kept");
  h.provider.destroy();
});

test("selecting and navigating a same-origin search tab during loading transfers ownership to the user", async () => {
  let h;
  h = harness({
    onCollect: () => {
      const tab = h.tabs.values().next().value;
      h.win.gBrowser.selectedTab = tab;
      tab.linkedBrowser.currentURI.spec =
        "https://www.amazon.co.jp/s?k=user-query";
    },
  });
  const result = await h.start();
  assert.equal(errorData(result).code, "search_target_changed");
  const preserved = await h.call("close", result.structuredContent.searchId);
  assert.equal(preserved.closed, false);
  assert.equal(h.tabs.size, 1);
});

test("the overall request deadline also bounds stalled engine initialization before a tab exists", async () => {
  const h = harness();
  h.provider.searchService = { getVisibleEngines: () => new Promise(() => {}) };
  const started = Date.now();
  const result = await h.start({ timeoutMs: 1000 });
  assert.equal(errorData(result).code, "search_timeout");
  assert.equal(h.tabs.size, 0);
  assert.ok(Date.now() - started < 1800);
});

test("cancelling after a proved HTTP redirect closes its unchanged owned tab", async () => {
  const controller = new AbortController();
  const h = harness({
    redirect: "https://www.amazon.co.jp/s?k=canonical",
    state: { state: "loading" },
    onCollect: () => controller.abort(),
  });
  await assert.rejects(
    h.provider.execute(
      "zen_search",
      { ...identity, windowId: "window", engineId: "amazon", query: "test" },
      client,
      controller.signal,
    ),
    { code: "cancelled" },
  );
  assert.equal(h.tabs.size, 0);
  assert.equal(h.provider.sessions.size, 0);
});

test("a failed session cannot navigate using a missing or failed result snapshot", async () => {
  const h = harness({ state: { state: "challenge", items: [] } });
  const first = await h.start();
  const next = await h.call("next", first.structuredContent.searchId);
  assert.equal(errorData(next).code, "search_target_changed");
  assert.equal(
    h.calls.filter(
      (item) =>
        item.name === "zen_page_navigate" || item.name === "zen_page_action",
    ).length,
    0,
  );
  h.provider.destroy();
});

test("native tab ownership works with Firefox documentGlobal without ownerGlobal", async () => {
  for (const ownerAPI of ["documentGlobal"]) {
    const h = harness({ ownerAPI });
    const result = await h.start();
    assert.equal(result.status, "ready");
    assert.equal((await h.call("close", result.searchId)).closed, true);
    assert.equal(h.tabs.size, 0);
  }
});

test("unexpected browser failures are distinct from repairable adapter errors and do not echo exception contents", async () => {
  const h = harness();
  h.provider.collect = async () => {
    throw new Error("private internal detail");
  };
  const result = await h.start();
  assert.equal(errorData(result).code, "search_failed");
  assert.equal(errorData(result).repairable, false);
  assert.ok(!JSON.stringify(result).includes("private internal detail"));
  h.provider.destroy();
});

test("site-added parameters preserve redirect ownership but replaced query values do not", async () => {
  for (const [original, expected] of [
    ["https://www.amazon.co.jp/s?k=test&trace=site", "ready"],
    ["https://www.amazon.co.jp/s?k=other", "search_target_changed"],
    ["https://other.example/s?k=test", "search_target_changed"],
  ]) {
    const h = harness({
      redirect: "https://www.amazon.co.jp/s?k=canonical",
      redirectOriginal: original,
    });
    const value = await h.start({ query: "test" });
    assert.equal(value.status ?? errorData(value).code, expected);
    h.provider.destroy();
  }
});

test("selecting then leaving a search tab permanently transfers ownership", async () => {
  const h = harness();
  const value = await h.start();
  const tab = h.tabs.get(value.tabId);
  const selected = new Event("TabSelect");
  Object.defineProperty(selected, "target", { value: tab });
  h.win.gBrowser.tabContainer.dispatchEvent(selected);
  assert.equal((await h.call("close", value.searchId)).closed, false);
  assert.equal(h.tabs.size, 1);
});

const batchRows = (from, rowCount, image = false) =>
  Array.from({ length: rowCount }, (_, index) => ({
    id: String(from + index),
    title: `Result ${from + index}`,
    url: image
      ? "https://example.com/gallery"
      : `https://example.com/item/${from + index}`,
    ...(image
      ? {
          type: "image",
          image: `https://example.com/photo/${from + index}.jpg`,
        }
      : {}),
  }));
const appendPager = {
  mode: "append",
  currentPage: null,
  totalPages: null,
  totalResults: null,
  next: null,
  previous: null,
  pages: [],
};

test("append cursors deliver every loaded row past 100 in bounded caller-sized batches", async () => {
  const h = harness({
    sameDocument: true,
    pagedWindow: true,
    state: { items: batchRows(0, 260), pagination: appendPager },
  });
  let v = await h.start({ limit: 20 });
  const all = [];
  for (let n = 0; n < 13; n++) {
    assert.equal(v.status, "ready");
    assert.equal(v.items.length, 20);
    all.push(...v.items.map((i) => i.id));
    if (n < 12) {
      v = await h.call("next", v.searchId, { limit: 20 });
    }
  }
  assert.equal(new Set(all).size, 260);
  assert.deepEqual(
    all,
    Array.from({ length: 260 }, (_, i) => String(i)),
  );
  assert.equal(v.pagination.next, null);
  assert.equal(
    h.calls.filter(
      (c) => c.name === "zen_page_action" || c.name === "zen_page_navigate",
    ).length,
    0,
  );
  assert.equal(
    errorData(await h.call("next", v.searchId)).code,
    "search_page_unavailable",
  );
  h.provider.destroy();
});

test("cached append rows drain before one actual More click, including image records sharing a page", async () => {
  let clicks = 0;
  const h = harness({
    sameDocument: true,
    pagedWindow: true,
    state: {
      items: batchRows(0, 40, true),
      pagination: { ...appendPager, next: { selector: ".more", href: null } },
    },
    onClick: (state) => {
      clicks++;
      state.items.push(...batchRows(40, 120, true));
      state.pagination.next = null;
    },
  });
  let v = await h.start({ limit: 20 });
  const ids = [...v.items.map((i) => i.id)];
  v = await h.call("next", v.searchId, { limit: 20 });
  ids.push(...v.items.map((i) => i.id));
  assert.equal(clicks, 0);
  while (v.pagination.next) {
    v = await h.call("next", v.searchId, { limit: 20 });
    assert.equal(v.status, "ready");
    ids.push(...v.items.map((i) => i.id));
  }
  assert.equal(clicks, 1);
  assert.equal(ids.length, 160);
  assert.equal(new Set(ids).size, 160);
  h.provider.destroy();
});

test("a post-navigation actor race is observed without sending a second navigation", async () => {
  for (const code of [
    "target_changed",
    "stale_document",
    "operation_timeout",
  ]) {
    const h = harness({ navigationReadError: code });
    const first = await h.start();
    const next = await h.call("next", first.searchId);
    assert.equal(next.status, "ready");
    assert.equal(next.pagination.currentPage, 2);
    assert.equal(
      h.calls.filter((c) => c.name === "zen_page_navigate").length,
      1,
    );
    h.provider.destroy();
  }
});

test("a timed-out read can recover inside the search budget without retrying a mutation", async () => {
  let queries = 0;
  const h = harness({
    onCollect: () => {
      if (queries++ === 0) {
        throw Object.assign(new Error("Old actor timed out"), {
          code: "operation_timeout",
        });
      }
    },
  });
  const first = await h.start();
  assert.equal(first.status, "ready");
  assert.equal(h.calls.filter((c) => c.load).length, 1);
  h.provider.destroy();
});

test("an anchor marked click uses one trusted action instead of losing its page handler", async () => {
  const h = harness({
    state: {
      pagination: {
        ...appendPager,
        mode: "replace",
        next: {
          selector: "a.more",
          href: "https://www.amazon.co.jp/s?k=cable&page=2",
          action: "click",
        },
      },
    },
  });
  const first = await h.start();
  const next = await h.call("next", first.searchId);
  assert.equal(next.status, "ready");
  assert.equal(h.calls.filter((c) => c.name === "zen_page_action").length, 1);
  assert.equal(h.calls.filter((c) => c.name === "zen_page_navigate").length, 0);
  h.provider.destroy();
});

test("a user takeover refuses buffered results too and preserves the tab", async () => {
  const h = harness({
    sameDocument: true,
    pagedWindow: true,
    state: { items: batchRows(0, 40), pagination: appendPager },
  });
  const first = await h.start({ limit: 20 });
  h.win.gBrowser.selectedTab = h.tabs.get(first.tabId);
  assert.equal(
    errorData(await h.call("next", first.searchId)).code,
    "search_target_changed",
  );
  assert.equal((await h.call("close", first.searchId)).closed, false);
});

test("search renders only its background operation and restores activity after success or failure", async () => {
  for (const failure of [false, true]) {
    let reads = 0;
    const h = harness({
      rendering: true,
      onCollect: (_state, _args, browser) => {
        reads++;
        assert.equal(browser.docShellIsActive, true);
        assert.equal(h.win.gBrowser.selectedTab.unrelated, true);
        if (failure) {
          throw Object.assign(new Error("Broken fixture"), {
            code: "search_adapter_broken",
          });
        }
      },
    });
    const result = await h.start();
    assert.ok(reads > 0);
    const data = result.structuredContent ?? result;
    assert.equal(
      failure ? data.error.code : data.status,
      failure ? "search_adapter_broken" : "ready",
    );
    const browser = h.tabs.get(data.tabId).linkedBrowser;
    assert.equal(browser.docShellIsActive, false);
    assert.equal(browser.renderLayers, false);
    if (!failure) {
      await h.call("next", data.searchId);
      assert.equal(browser.docShellIsActive, false);
    }
    h.provider.destroy();
  }
});

test("a tab selected during collection retains its active rendering and ownership", async () => {
  const h = harness({
    rendering: true,
    onCollect: () => {
      h.win.gBrowser.selectedTab = [...h.tabs.values()][0];
    },
  });
  const result = await h.start();
  const data = result.structuredContent;
  assert.equal(data.error.code, "search_target_changed");
  assert.equal(h.tabs.get(data.tabId).linkedBrowser.docShellIsActive, true);
  assert.equal((await h.call("close", data.searchId)).closed, false);
});

test("hydrated replacement cards and pagers may update within the same owned document", async () => {
  const h = harness({ sameDocument: true });
  const first = await h.start();
  h.state.items[0].image = "https://example.com/larger-thumbnail.jpg";
  h.state.items.push({ title: "Late card", url: "https://example.com/late" });
  h.state.pagination.pages = [
    { number: 2, href: h.state.pagination.next.href },
  ];
  h.bump();
  const next = await h.call("next", first.searchId);
  assert.equal(next.status, "ready");
  assert.equal(h.calls.filter((c) => c.name === "zen_page_navigate").length, 1);
  assert.equal(h.win.gBrowser.selectedTab.unrelated, true);
  h.provider.destroy();
});

test("pager preparation can load rows before its control disappears without retrying input", async () => {
  for (const actionReadError of [undefined, "unstable_element"]) {
    const h = harness({
      sameDocument: true,
      actionReadError,
      state: {
        items: batchRows(0, 2),
        pagination: {
          ...appendPager,
          next: { selector: "body", href: null, action: "scroll" },
        },
      },
      onClick: (state) => {
        state.items.push(...batchRows(2, 2));
        state.pagination.next = null;
      },
    });
    const first = await h.start();
    const next = await h.call("next", first.searchId);
    assert.equal(next.status, "ready");
    assert.equal(next.items.length, 2);
    assert.equal(next.pagination.next, null);
    const inputs = h.calls.filter((c) => c.name === "zen_page_action");
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].args.action, "click");
    assert.equal(
      h.calls.filter((c) => c.name === "zen_page_navigate").length,
      0,
    );
    assert.equal(
      errorData(await h.call("next", first.searchId)).code,
      "search_page_unavailable",
    );
    assert.equal(h.calls.filter((c) => c.name === "zen_page_action").length, 1);
    h.provider.destroy();
  }
});
