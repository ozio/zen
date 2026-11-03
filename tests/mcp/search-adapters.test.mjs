// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { runInNewContext } from "node:vm";

const moduleURL = (source) =>
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const adaptersURL = new URL(
  "../../src/zen/mcp/ZenMcpSearchAdapters.sys.mjs",
  import.meta.url,
).href;
const {
  BUILTIN_SEARCH_ADAPTERS,
  allowedSearchURL,
  findSearchAdapter,
  normalizeSearchItems,
  validateSearchAdapter,
} = await import(adaptersURL);
const snapshotSource = (
  await readFile(
    new URL("../../src/zen/mcp/ZenMcpSearchSnapshot.sys.mjs", import.meta.url),
    "utf8",
  )
).replace(
  "resource:///modules/zen/mcp/ZenMcpSearchAdapters.sys.mjs",
  adaptersURL,
);
const { snapshotSearchDocument } = await import(moduleURL(snapshotSource));

function adapter(changes = {}) {
  return {
    id: "fixture",
    name: "Fixture search",
    version: 1,
    origins: ["https://search.example"],
    paths: ["/search"],
    rows: ".row",
    fields: {
      id: { attribute: "data-id" },
      title: { selector: "h2" },
      url: { selector: "a", attribute: "href" },
      snippet: { selector: ".snippet" },
    },
    ready: "#results",
    empty: "#empty",
    loading: "#loading",
    challenge: "#challenge",
    login: "#login",
    pagination: {
      next: "#next",
      previous: "#previous",
      currentPage: "#current",
      totalPages: "#total-pages",
      totalResults: "#total-results",
      pages: ".page",
    },
    ...changes,
  };
}

// These fakes exercise the collector state machine and data boundaries, not CSS
// parsing or layout. The packaged Gecko probe covers real selectors and layout.
class FakeElement {
  constructor(tag, text = "", attrs = {}, children = []) {
    this.localName = tag;
    this.attrs = { ...attrs };
    this.hidden = false;
    this.disabled = false;
    this.style = { display: "block", visibility: "visible" };
    this.selectors = new Map();
    this.childNodes = [];
    if (text) {
      this.childNodes.push({ nodeValue: text, parentElement: this });
    }
    for (const child of children) {
      child.parentElement = this;
      this.childNodes.push(child);
    }
  }
  querySelectorAll(selector) {
    if (selector === "[") {
      throw new SyntaxError("Invalid selector");
    }
    return this.selectors.get(selector) ?? [];
  }
  getAttribute(key) {
    return Object.hasOwn(this.attrs, key) ? this.attrs[key] : null;
  }
  hasAttribute(key) {
    return Object.hasOwn(this.attrs, key);
  }
  getClientRects() {
    return this.style.display === "none" ? [] : [{ width: 10, height: 10 }];
  }
  closest(selector) {
    for (let node = this; node; node = node.parentElement) {
      if (
        selector === '[hidden], [aria-hidden="true"]' &&
        (node.hidden ||
          node.hasAttribute("hidden") ||
          node.getAttribute("aria-hidden") === "true")
      ) {
        return node;
      }
      if (selector === "[inert]" && node.hasAttribute("inert")) {
        return node;
      }
    }
    return null;
  }
}

function fixtureWindow(rows = [], controls = {}) {
  const doc = new FakeElement("document");
  doc.documentURI = "https://search.example/search?q=fixture";
  doc.readyState = "complete";
  const ready = new FakeElement("section");
  doc.selectors.set(".row", rows);
  doc.selectors.set("#results", [ready]);
  for (const [selector, nodes] of Object.entries(controls)) {
    doc.selectors.set(selector, Array.isArray(nodes) ? nodes : [nodes]);
  }
  const all = new Set([ready, ...rows, ...Object.values(controls).flat()]);
  const attach = (element) => {
    if (element.localName) {
      all.add(element);
      element.ownerDocument = doc;
      for (const nodes of element.selectors.values()) {
        for (const node of nodes) {
          node.parentElement ??= element;
          attach(node);
        }
      }
      for (const child of element.childNodes) {
        if (child.localName) {
          attach(child);
        }
      }
    }
  };
  for (const element of [...all]) {
    attach(element);
  }
  doc.selectors.set("*", [...all]);
  doc.createTreeWalker = (node) => {
    const values = [];
    const visit = (element) => {
      for (const child of element.childNodes) {
        if (child.localName) {
          visit(child);
        } else {
          values.push(child);
        }
      }
    };
    visit(node);
    let index = 0;
    return { nextNode: () => values[index++] ?? null };
  };
  return {
    document: doc,
    windowGlobalChild: { innerWindowId: 42 },
    getComputedStyle: (node) => node.style,
  };
}

function row(id = "first", text = `Title ${id}`, href = `/item/${id}`) {
  const item = new FakeElement("article", "", { "data-id": id });
  item.selectors.set("h2", [new FakeElement("h2", text)]);
  item.selectors.set("a", [new FakeElement("a", "", { href })]);
  item.selectors.set(".snippet", [new FakeElement("p", `Description ${id}`)]);
  return item;
}

test("the five built-ins match their real search scopes without independent URL templates", () => {
  const cases = [
    ["https://www.amazon.co.jp/s/ref=nb_sb_noss?field-keywords=x", "amazon-jp"],
    ["https://www.amazon.co.jp/-/en/s?page=2", "amazon-jp"],
    ["https://jp.mercari.com/en/search?keyword=x", "mercari-jp"],
    ["https://duckduckgo.com/?q=x", "duckduckgo"],
    ["https://www.google.com/search?q=x", "google"],
    ["https://github.com/search?q=x&type=repositories", "github"],
  ];
  for (const [url, id] of cases) {
    assert.equal(findSearchAdapter(url)?.id, id);
  }
  assert.equal(BUILTIN_SEARCH_ADAPTERS.length, 5);
  assert.ok(Object.isFrozen(BUILTIN_SEARCH_ADAPTERS[0].fields));
  assert.ok(
    BUILTIN_SEARCH_ADAPTERS.every(
      (value) => !Object.hasOwn(value, "searchUrl"),
    ),
  );
  assert.equal(findSearchAdapter("https://www.google.com/searches"), null);
  assert.equal(
    findSearchAdapter("https://github.com.evil.example/search?q=x"),
    null,
  );
  assert.equal(
    findSearchAdapter("https://user:secret@github.com/search"),
    null,
  );
  assert.equal(findSearchAdapter("javascript:alert(1)"), null);
});

test("validation returns independent JSON data and supports local custom origins", () => {
  const input = adapter({ origins: ["http://127.0.0.1:8765"] });
  const output = validateSearchAdapter(input);
  assert.notEqual(output, input);
  assert.notEqual(output.fields, input.fields);
  assert.notEqual(output.origins, input.origins);
  input.fields.title.selector = "changed";
  assert.equal(output.fields.title.selector, "h2");
  assert.equal(
    allowedSearchURL(output, "http://127.0.0.1:8765/search/page/2"),
    true,
  );
  assert.equal(
    allowedSearchURL(output, "http://127.0.0.1:8765/search-other"),
    false,
  );
  assert.deepEqual(JSON.parse(JSON.stringify(output)), output);
  const foreign = runInNewContext(
    `JSON.parse(${JSON.stringify(JSON.stringify(adapter()))})`,
  );
  assert.deepEqual(
    validateSearchAdapter(foreign),
    validateSearchAdapter(adapter()),
  );
  assert.throws(
    () =>
      normalizeSearchItems(
        [runInNewContext("new Date()")],
        "https://search.example/search",
      ),
    /plain object/,
  );
});

test("validation rejects accessors, sparse arrays, prototypes and executable/form attributes without reading them", () => {
  let accessed = false;
  const bad = adapter();
  Object.defineProperty(bad, "rows", {
    enumerable: true,
    get() {
      accessed = true;
      return ".row";
    },
  });
  assert.throws(() => validateSearchAdapter(bad), {
    code: "search_adapter_broken",
  });
  assert.equal(accessed, false);
  const array = ["https://search.example"];
  Object.defineProperty(array, 0, {
    enumerable: true,
    get() {
      accessed = true;
      return "https://search.example";
    },
  });
  assert.throws(
    () => validateSearchAdapter(adapter({ origins: array })),
    /accessors/,
  );
  assert.equal(accessed, false);
  const sparse = new Array(2);
  sparse[1] = "#results";
  assert.throws(
    () => validateSearchAdapter(adapter({ ready: sparse })),
    /dense/,
  );
  assert.throws(
    () => validateSearchAdapter(adapter({ rows: "x".repeat(2049) })),
    /oversized/,
  );
  assert.throws(
    () =>
      validateSearchAdapter(
        adapter({ origins: ["https://search.example/path"] }),
      ),
    /exact HTTP/,
  );
  assert.throws(
    () => validateSearchAdapter(adapter({ paths: ["/search?q="] })),
    /path prefixes/,
  );
  for (const attribute of ["value", "srcdoc", "onload", "onclick"]) {
    const value = adapter();
    value.fields.title.attribute = attribute;
    assert.throws(() => validateSearchAdapter(value), /attribute/);
  }
  const reserved = adapter();
  Object.defineProperty(reserved.fields, "__proto__", {
    value: {},
    enumerable: true,
  });
  assert.throws(() => validateSearchAdapter(reserved), /reserved/);
});

test("normalization makes Amazon canonical URLs, exact JPY prices and removes duplicates", () => {
  const output = normalizeSearchItems(
    [
      {
        id: "B012345678",
        title: "  Cable\nUSB-C  ",
        url: "/item/dp/B012345678?tag=tracking",
        priceText: "¥1,480",
        image: "//images.example/cable.jpg",
        sponsored: "Sponsored",
      },
      {
        id: "another-id",
        title: "Same cable",
        url: "https://www.amazon.co.jp/dp/B012345678",
      },
      { title: "Invalid link", url: "javascript:alert(1)" },
      { title: "Blank link", url: "  " },
      { title: "", url: "https://example.com" },
    ],
    "https://www.amazon.co.jp/s?k=cable",
  );
  assert.equal(output.length, 1);
  assert.equal(output[0].title, "Cable USB-C");
  assert.equal(output[0].url, "https://www.amazon.co.jp/dp/B012345678");
  assert.deepEqual(output[0].price, {
    text: "¥1,480",
    amount: 1480,
    currency: "JPY",
  });
  assert.equal(output[0].image, "https://images.example/cable.jpg");
  assert.equal(output[0].sponsored, true);
  assert.equal(output[0].position, 1);
});

test("normalization unwraps only genuine result redirects and rejects unsafe decoded destinations", () => {
  const output = normalizeSearchItems(
    [
      { title: "DDG link", url: "/l/?uddg=https%3A%2F%2Fexample.org%2Fpage" },
      { title: "Unsafe", url: "/l/?uddg=javascript%3Aalert(1)" },
      {
        title: "Lookalike domain",
        url: "https://evilduckduckgo.com/l/?uddg=https%3A%2F%2Fsecret.example",
      },
    ],
    "https://duckduckgo.com/?q=x",
  );
  assert.deepEqual(
    output.map((value) => value.url),
    [
      "https://example.org/page",
      "https://evilduckduckgo.com/l/?uddg=https%3A%2F%2Fsecret.example",
    ],
  );
  const google = normalizeSearchItems(
    [{ title: "Google link", url: "/url?q=https%3A%2F%2Fexample.org" }],
    "https://www.google.com/search?q=x",
  );
  assert.equal(google[0].url, "https://example.org/");
  const unknown = normalizeSearchItems(
    [{ title: "Unknown currency", url: "/item/1", priceText: "$20" }],
    "https://shop.example/search",
  );
  assert.deepEqual(unknown[0].price, {
    text: "$20",
    amount: null,
    currency: null,
  });
});

test("normalization bounds and inspects records without invoking supplied accessors", () => {
  let accessed = false;
  const record = { title: "Title", url: "https://example.org" };
  Object.defineProperty(record, "priceText", {
    enumerable: true,
    get() {
      accessed = true;
      return "¥1";
    },
  });
  assert.throws(
    () => normalizeSearchItems([record], "https://search.example/search"),
    /accessors/,
  );
  assert.equal(accessed, false);
  assert.throws(
    () => normalizeSearchItems(new Array(201), "https://search.example/search"),
    /bounded/,
  );
  assert.throws(
    () => normalizeSearchItems([new Date()], "https://search.example/search"),
    /plain object/,
  );
  const records = Array.from({ length: 5 }, (_, index) => ({
    title: `Title ${index}`,
    url: `/item/${index}`,
  }));
  assert.equal(
    normalizeSearchItems(records, "https://search.example/search", 2).length,
    2,
  );
  assert.equal(records.length, 5);
});

test("collector distinguishes complete-but-broken, delayed loading, explicit empty and ready results", () => {
  const pending = fixtureWindow();
  pending.document.selectors.delete("#results");
  pending.document.readyState = "interactive";
  assert.equal(snapshotSearchDocument(pending, adapter()).state, "loading");
  pending.document.readyState = "complete";
  assert.equal(snapshotSearchDocument(pending, adapter()).state, "broken");
  const broken = fixtureWindow();
  assert.equal(snapshotSearchDocument(broken, adapter()).state, "broken");
  const empty = fixtureWindow([], {
    "#empty": new FakeElement("p", "Nothing found"),
  });
  assert.equal(snapshotSearchDocument(empty, adapter()).state, "empty");
  empty.document.selectors.get("#empty")[0].hidden = true;
  assert.equal(snapshotSearchDocument(empty, adapter()).state, "broken");
  const ready = snapshotSearchDocument(fixtureWindow([row()]), adapter());
  assert.equal(ready.state, "ready");
  assert.equal(ready.documentId, "42");
  assert.deepEqual(ready.items[0], {
    id: "first",
    title: "Title first",
    url: "/item/first",
    snippet: "Description first",
  });
  assert.deepEqual(JSON.parse(JSON.stringify(ready)), ready);
});

test("collector does not leak existing results through visible login/challenge and respects busy state", () => {
  for (const [selector, expected] of [
    ["#login", "login"],
    ["#challenge", "challenge"],
  ]) {
    const value = snapshotSearchDocument(
      fixtureWindow([row()], { [selector]: new FakeElement("section") }),
      adapter(),
    );
    assert.equal(value.state, expected);
    assert.deepEqual(value.items, []);
  }
  const busy = fixtureWindow([row()], { "#loading": new FakeElement("div") });
  assert.equal(snapshotSearchDocument(busy, adapter()).state, "loading");
  busy.document.selectors.get("#loading")[0].style.display = "none";
  assert.equal(snapshotSearchDocument(busy, adapter()).state, "ready");
});

test("collector excludes script/style/form values and hidden text from configured result fields", () => {
  const value = row();
  const hiddenStyle = new FakeElement("span", "CSS-hidden account data");
  hiddenStyle.style.display = "none";
  const snippet = new FakeElement("p", "Visible", {}, [
    new FakeElement("script", "secret account JSON"),
    new FakeElement("style", "secret style"),
    new FakeElement("input", "secret input", { value: "secret value" }),
    new FakeElement("span", "hidden content", { "aria-hidden": "true" }),
    hiddenStyle,
    new FakeElement("strong", "result"),
  ]);
  value.selectors.set(".snippet", [snippet]);
  const output = snapshotSearchDocument(fixtureWindow([value]), adapter());
  assert.equal(output.items[0].snippet, "Visible result");
});

test("generic empty containers need their configured explicit no-result phrase", () => {
  const value = adapter({
    emptyText: ["Your search did not match any results"],
  });
  const unrelated = fixtureWindow([], {
    "#empty": new FakeElement("section", "Sign in to search code"),
  });
  assert.equal(snapshotSearchDocument(unrelated, value).state, "broken");
  unrelated.document.selectors.get("#empty")[0].childNodes[0].nodeValue =
    "YOUR SEARCH DID NOT MATCH ANY RESULTS. Try another query.";
  assert.equal(snapshotSearchDocument(unrelated, value).state, "empty");
  assert.throws(
    () => validateSearchAdapter(adapter({ emptyText: [/no results/] })),
    /literal/,
  );
});

test("collector pagination uses actual controls, preserves unknown totals and rejects unsafe controls", () => {
  const next = new FakeElement("a", "Next", { href: "/search?page=2" });
  const previous = new FakeElement("button", "Previous", {
    "aria-disabled": "true",
  });
  const page2 = new FakeElement("a", "2", { href: "/search?page=2" });
  const page9 = new FakeElement("a", "9", { href: "/search?page=9" });
  const output = snapshotSearchDocument(
    fixtureWindow([row()], {
      "#next": next,
      "#previous": previous,
      "#current": new FakeElement("span", "1"),
      ".page": [page2, page9],
    }),
    adapter(),
  );
  assert.deepEqual(output.pagination.next, {
    selector: "#next",
    href: "https://search.example/search?page=2",
  });
  assert.equal(output.pagination.previous, null);
  assert.equal(output.pagination.currentPage, 1);
  assert.equal(output.pagination.totalPages, null);
  assert.equal(output.pagination.totalResults, null);
  assert.deepEqual(
    output.pagination.pages.map((value) => value.number),
    [2, 9],
  );
  next.attrs.href = "javascript:alert(1)";
  assert.equal(
    snapshotSearchDocument(fixtureWindow([row()], { "#next": next }), adapter())
      .pagination.next,
    null,
  );
  next.attrs.href = "https://elsewhere.example/search?page=2";
  assert.equal(
    snapshotSearchDocument(fixtureWindow([row()], { "#next": next }), adapter())
      .pagination.next,
    null,
  );
  const more = snapshotSearchDocument(
    fixtureWindow([row()], { "#next": new FakeElement("button", "More") }),
    adapter({ pagination: { next: "#next", mode: "append" } }),
  );
  assert.deepEqual(more.pagination.next, { selector: "#next", href: null });
  assert.equal(more.pagination.mode, "append");
});

test("collector reports totals only from configured exact count markers", () => {
  const value = snapshotSearchDocument(
    fixtureWindow([row()], {
      "#total-pages": new FakeElement("span", "23 pages"),
      "#total-results": new FakeElement("span", "1,234 results"),
    }),
    adapter(),
  );
  assert.equal(value.pagination.totalPages, 23);
  assert.equal(value.pagination.totalResults, 1234);
  for (const label of [
    "About 1,234 results",
    "1–48 of 1234",
    "1.2k results",
    "1 2 3",
  ]) {
    assert.equal(
      snapshotSearchDocument(
        fixtureWindow([row()], {
          "#total-results": new FakeElement("span", label),
        }),
        adapter(),
      ).pagination.totalResults,
      null,
    );
  }
});

test("collector discovers open shadow roots and bounds DOM before evaluating field selectors", () => {
  const value = row();
  const win = fixtureWindow([value]);
  const root = new FakeElement("shadow-root");
  root.selectors.set(".row", [value]);
  root.selectors.set("*", [value]);
  const host = new FakeElement("section");
  host.shadowRoot = root;
  win.document.selectors.set("*", [host]);
  win.document.selectors.set(".row", []);
  assert.equal(snapshotSearchDocument(win, adapter()).items.length, 1);
  let selectorRead = false;
  const huge = fixtureWindow();
  huge.document.querySelectorAll = (selector) => {
    if (selector === "*") {
      return { length: 50001 };
    }
    selectorRead = true;
    throw new Error("Should refuse before configured queries");
  };
  assert.throws(
    () => snapshotSearchDocument(huge, adapter()),
    /element budget/,
  );
  assert.equal(selectorRead, false);
});

test("collector signature is independent of caller limit and detects later result changes", () => {
  const rows = Array.from({ length: 4 }, (_, index) => row(String(index)));
  const win = fixtureWindow(rows);
  const limited = snapshotSearchDocument(win, adapter(), 1);
  const complete = snapshotSearchDocument(win, adapter(), 4);
  assert.equal(limited.items.length, 1);
  assert.equal(limited.truncated, true);
  assert.equal(complete.truncated, false);
  assert.equal(limited.signature, complete.signature);
  rows[3].selectors.get("h2")[0].childNodes[0].nodeValue = "Changed late card";
  assert.notEqual(
    snapshotSearchDocument(win, adapter(), 1).signature,
    limited.signature,
  );
});

test("collector refuses invalid CSS and out-of-scope documents as repairable adapter failures", () => {
  assert.throws(
    () => snapshotSearchDocument(fixtureWindow(), adapter({ rows: "[" })),
    { code: "search_adapter_broken" },
  );
  const win = fixtureWindow();
  win.document.documentURI = "https://unrelated.example/search";
  assert.throws(() => snapshotSearchDocument(win, adapter()), /outside/);
});

test("Mercari cards extract the visible product image alternative as their title", () => {
  const mercari = findSearchAdapter(
    "https://jp.mercari.com/search?keyword=cable",
  );
  const card = new FakeElement("li");
  const image = new FakeElement("img", "", {
    alt: "USB-C ケーブルのサムネイル",
  });
  const link = new FakeElement("a", "", { href: "/item/m12345" });
  card.selectors.set("img[alt]", [image]);
  card.selectors.set('a[data-testid="thumbnail-link"]', [link]);
  const win = fixtureWindow([card]);
  win.document.documentURI = "https://jp.mercari.com/search?keyword=cable";
  win.document.selectors.set(mercari.rows, [card]);
  const snapshot = snapshotSearchDocument(win, mercari);
  assert.equal(snapshot.state, "ready");
  assert.equal(snapshot.items[0].title, "USB-C ケーブルのサムネイル");
  assert.equal(
    normalizeSearchItems(snapshot.items, win.document.documentURI)[0].url,
    "https://jp.mercari.com/item/m12345",
  );
});

test("image records keep distinct pictures from one source page and merge duplicate images", () => {
  const result = normalizeSearchItems(
    [
      {
        type: "image",
        id: "a",
        title: "First photo",
        url: "/gallery",
        image: "/first.jpg",
      },
      {
        type: "image",
        id: "b",
        title: "Second photo",
        url: "/gallery",
        image: "/second.jpg",
      },
      {
        type: "image",
        id: "c",
        title: "Same photo elsewhere",
        url: "/other",
        image: "/first.jpg",
      },
    ],
    "https://images.example/search",
  );
  assert.equal(result.length, 2);
  assert.ok(result.every((i) => i.type === "image"));
});

test("price ranges and old/new price combinations retain text without claiming one amount", () => {
  for (const priceText of [
    "JPY 457 to JPY 1,142",
    "JPY 457 JPY 1,730",
    "USD 1.00–2.00",
  ]) {
    const [record] = normalizeSearchItems(
      [{ title: "Cable", url: "/item", priceText }],
      "https://www.ebay.com/sch/i.html",
    );
    assert.equal(record.price.amount, null);
    assert.equal(record.price.text, priceText);
  }
});

test("collector windows scan later rendered rows without increasing the 100-card extraction budget", () => {
  const rows = Array.from({ length: 230 }, (_, i) => row(String(i)));
  const win = fixtureWindow(rows);
  const first = snapshotSearchDocument(win, adapter(), 100, 0),
    second = snapshotSearchDocument(win, adapter(), 100, 100),
    last = snapshotSearchDocument(win, adapter(), 100, 200);
  assert.deepEqual(
    [first.items.length, second.items.length, last.items.length],
    [100, 100, 30],
  );
  assert.equal(second.items[0].id, "100");
  assert.equal(last.nextOffset, 230);
  assert.equal(last.hasMoreRows, false);
  assert.equal(first.matchedRows, 230);
  assert.throws(
    () => snapshotSearchDocument(win, adapter(), 100, 10001),
    /offset/,
  );
});

test("a real anchor can explicitly retain its click-driven pagination behavior", () => {
  const definition = adapter({
    pagination: { next: "#next", nextAction: "click" },
  });
  const win = fixtureWindow([row()], {
    "#next": new FakeElement("a", "More", { href: "/search?page=2" }),
  });
  const snap = snapshotSearchDocument(win, definition);
  assert.equal(snap.pagination.next.action, "click");
  assert.equal(
    snap.pagination.next.href,
    "https://search.example/search?page=2",
  );
  assert.throws(
    () =>
      validateSearchAdapter(adapter({ pagination: { nextAction: "eval" } })),
    /action/,
  );
});

test("personal image and marketplace presets validate without a second search URL template", async () => {
  for (const presetName of ["google-images", "yandex-images", "ebay"]) {
    const preset = JSON.parse(
      await readFile(
        new URL(
          `../../configs/search-adapters/${presetName}.json`,
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const validated = validateSearchAdapter(preset.adapter);
    assert.equal(validated.id, presetName);
    assert.equal(preset.enabled, true);
    assert.equal(typeof preset.transformSource, "string");
  }
});

test("inline Google thumbnails cannot overflow the bounded transform response", async () => {
  const preset = JSON.parse(
    await readFile(
      new URL(
        "../../configs/search-adapters/google-images.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const rows = Array.from({ length: 100 }, (_, index) => ({
    id: String(index),
    title: `Image ${index}`,
    url: `https://example.com/${index}`,
    image: `data:image/jpeg;base64,${"A".repeat(4096)}`,
  }));
  rows[0].image = "https://example.com/thumbnail.jpg";
  assert.ok(Buffer.byteLength(JSON.stringify(rows)) > 262144);
  const result = runInNewContext(`(${preset.transformSource})(rows)`, { rows });
  assert.equal(result.length, 100);
  assert.equal(new Set(result.map((item) => item.id)).size, 100);
  assert.equal(result[0].image, rows[0].image);
  assert.ok(!JSON.stringify(result).includes("data:image"));
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 262144);
});

test("zero-area pager controls are not advertised as available", () => {
  const control = new FakeElement("a", "More", { href: "/search?page=2" });
  control.getClientRects = () => [{ width: 0, height: 0 }];
  const win = fixtureWindow([row()], { "#next": control });
  const snap = snapshotSearchDocument(
    win,
    adapter({ pagination: { next: "#next" } }),
  );
  assert.equal(snap.pagination.next, null);
});
