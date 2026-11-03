// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// A search engine owns its initial submission URL. These definitions describe
// only the document that submission produces; pagination also comes from DOM.
const definitions = [
  {
    id: "amazon-jp",
    name: "Amazon Japan",
    version: 1,
    origins: ["https://www.amazon.co.jp", "https://amazon.co.jp"],
    paths: ["/s", "/-/en/s", "/gp/search", "/errors/validateCaptcha", "/ap"],
    rows: '[data-component-type="s-search-result"][data-asin]:not([data-asin=""])',
    fields: {
      id: { attribute: "data-asin" },
      title: { selector: "h2" },
      url: {
        selector: ["a:has(h2)", "h2 a", 'a[href*="/dp/"]'],
        attribute: "href",
      },
      priceText: { selector: ".a-price .a-offscreen" },
      image: { selector: "img.s-image", attribute: "src" },
      rating: {
        selector: [
          ".a-icon-star-small .a-icon-alt",
          ".a-icon-star .a-icon-alt",
        ],
      },
      sponsored: {
        selector: ['[aria-label="Sponsored"]', '[aria-label="スポンサー"]'],
      },
    },
    ready: '.s-main-slot, [data-component-type="s-search-results"]',
    empty: '[data-component-type="s-no-results"]',
    loading: '.s-main-slot[aria-busy="true"]',
    challenge: ['form[action*="validateCaptcha"]', "#captchacharacters"],
    login:
      '#ap_signin_form input[type="password"], form[name="signIn"] input[type="password"]',
    pagination: {
      next: ".s-pagination-next:not(.s-pagination-disabled)",
      previous: ".s-pagination-previous:not(.s-pagination-disabled)",
      currentPage: '.s-pagination-selected[aria-current="page"]',
      pages:
        ".s-pagination-container a.s-pagination-item:not(.s-pagination-next):not(.s-pagination-previous)",
    },
  },
  {
    id: "mercari-jp",
    name: "Mercari Japan",
    version: 1,
    origins: ["https://jp.mercari.com"],
    paths: ["/search", "/en", "/signin", "/login"],
    rows: '[data-testid="item-cell"]:has(a[data-testid="thumbnail-link"]), [data-testid="item-cell"]:has(a[href*="/item/"])',
    fields: {
      title: {
        selector: "img[alt]",
        attribute: "alt",
      },
      url: {
        selector: ['a[data-testid="thumbnail-link"]', 'a[href*="/item/"]'],
        attribute: "href",
      },
      priceText: {
        selector: ['[data-testid="item-tile-price"]', '[data-testid="price"]'],
      },
      image: { selector: "img", attribute: "src" },
    },
    ready:
      '[data-testid="search-item-grid"], [data-testid="search-results"], [data-testid="search-result"]',
    empty: [
      '[data-testid="no-results"]',
      '[data-testid="search-no-result"]',
      '[data-testid="empty-state"]',
    ],
    loading:
      '[data-testid="search-results"][aria-busy="true"], [data-testid="search-loading"]',
    challenge: 'iframe[src*="captcha"], #challenge-running',
    login: 'form input[type="password"]',
    pagination: {
      next: [
        '[data-testid="pagination-next-button"] a[href]',
        'button[data-testid="pagination-next-button"]',
      ],
      previous: [
        '[data-testid="pagination-prev-button"] a[href]',
        '[data-testid="pagination-previous-button"] a[href]',
        'button[data-testid="pagination-prev-button"]',
      ],
      currentPage: 'main [aria-current="page"]',
      pages: 'main nav a[aria-label*="page"], main nav a[aria-label*="Page"]',
    },
  },
  {
    id: "duckduckgo",
    name: "DuckDuckGo",
    version: 1,
    origins: [
      "https://duckduckgo.com",
      "https://www.duckduckgo.com",
      "https://html.duckduckgo.com",
      "https://lite.duckduckgo.com",
    ],
    paths: ["/"],
    rows: 'article[data-testid="result"], .results .result:not(.result--ad)',
    fields: {
      title: { selector: ['[data-testid="result-title-a"]', ".result__a"] },
      url: {
        selector: ['[data-testid="result-title-a"]', ".result__a"],
        attribute: "href",
      },
      snippet: {
        selector: [
          '[data-result="snippet"]',
          '[data-testid="result-snippet"]',
          ".result__snippet",
        ],
      },
    },
    ready: '#links, [data-testid="mainline"], .results',
    empty: [
      '[data-testid="no-results"]',
      ".no-results",
      ".no-results__message",
    ],
    loading: '[data-testid="mainline"][aria-busy="true"]',
    challenge: [
      "#anomaly-modal",
      "#anomaly-modal__modal",
      'form[action*="anomaly"]',
    ],
    pagination: {
      mode: "append",
      next: [
        "button#more-results",
        '.nav-link input[type="submit"]',
        'input[type="submit"][value="Next"]',
        "a.result--more__btn",
      ],
      previous: 'input[type="submit"][value="Previous"]',
    },
  },
  {
    id: "google",
    name: "Google",
    version: 1,
    origins: [
      "https://www.google.com",
      "https://google.com",
      "https://www.google.co.jp",
      "https://consent.google.com",
    ],
    paths: ["/search", "/sorry", "/consent", "/m"],
    rows: "#search .tF2Cxc:has(h3), #search div.g:has(h3):not(:has(.tF2Cxc))",
    fields: {
      title: { selector: "h3" },
      url: { selector: "a:has(h3)", attribute: "href" },
      snippet: { selector: [".VwiC3b", ".IsZvec", '[data-sncf="1"]'] },
    },
    ready: "#search",
    empty: "#topstuff .card-section",
    emptyText: [
      "did not match any documents.",
      "一致する情報は見つかりませんでした",
    ],
    loading: '#search[aria-busy="true"]',
    challenge: ["#captcha-form", ".g-recaptcha", 'form[action*="/sorry/"]'],
    login: 'form[action*="ServiceLogin"] input[type="password"]',
    pagination: {
      next: "#pnnext",
      previous: "#pnprev",
      currentPage: "#botstuff td.cur",
      pages:
        '#botstuff a[aria-label^="Page "], #botstuff a[aria-label^="ページ "]',
    },
  },
  {
    id: "github",
    name: "GitHub",
    version: 1,
    origins: ["https://github.com"],
    paths: ["/search", "/login", "/session", "/sessions"],
    rows: '[data-testid="results-list"] > div:has(h3 a), .repo-list-item',
    fields: {
      title: { selector: ["h3 a", ".repo-list-name a"] },
      url: { selector: ["h3 a", ".repo-list-name a"], attribute: "href" },
      snippet: {
        selector: [
          '[data-testid="result-description"]',
          '[class*="search-match"]',
          ".search-result-description",
          ".repo-list-description",
        ],
      },
    },
    ready:
      '[data-testid="results-list"], .repo-list, [data-testid="search-results"]',
    empty: [
      '[data-testid="search-no-results"]',
      '[data-testid="no-results"]',
      ".blankslate:has(h3)",
    ],
    emptyText: [
      "Your search did not match any",
      "We couldn’t find any",
      "We couldn't find any",
      "No results found",
    ],
    loading: '[data-testid="results-list"][aria-busy="true"]',
    challenge: '#captcha-container, iframe[src*="captcha"]',
    login: 'form[action="/session"] input[type="password"]',
    pagination: {
      next: 'main a[rel="next"], main button[rel="next"]',
      previous: 'main a[rel="prev"], main button[rel="prev"]',
      currentPage: 'main [aria-current="page"]',
      pages:
        'main nav a[aria-label^="Page "], main .pagination a[aria-label^="Page "]',
    },
  },
];

const TOP_KEYS = new Set([
  "id",
  "name",
  "version",
  "origins",
  "paths",
  "rows",
  "fields",
  "ready",
  "empty",
  "emptyText",
  "loading",
  "challenge",
  "login",
  "pagination",
]);
const PAGINATION_KEYS = new Set([
  "nextAction",
  "previousAction",
  "next",
  "previous",
  "currentPage",
  "totalPages",
  "totalResults",
  "pages",
  "mode",
]);
const STATE_KEYS = ["ready", "empty", "loading", "challenge", "login"];

function fail(message) {
  const error = new Error(message);
  error.code = "search_adapter_broken";
  throw error;
}

function assertData(condition, message) {
  if (!condition) {
    fail(message);
  }
}

function object(value, keys, name) {
  const prototype =
    value && typeof value === "object"
      ? Object.getPrototypeOf(value)
      : undefined;
  assertData(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      (prototype === null ||
        (prototype && Object.getPrototypeOf(prototype) === null)),
    `${name} must be a plain object`,
  );
  assertData(
    Object.getOwnPropertySymbols(value).length === 0,
    `${name} has unsupported symbol properties`,
  );
  const entries = Object.getOwnPropertyDescriptors(value);
  for (const [key, property] of Object.entries(entries)) {
    assertData(
      Object.hasOwn(property, "value") && property.enumerable,
      `${name} cannot contain accessors`,
    );
    assertData(!keys || keys.has(key), `${name} contains an unsupported field`);
    assertData(
      !["__proto__", "constructor", "prototype"].includes(key),
      `${name} contains a reserved field`,
    );
  }
  return entries;
}

function dataArray(value, maximum, name) {
  assertData(Array.isArray(value), `${name} must be an array`);
  const properties = Object.getOwnPropertyDescriptors(value);
  const length = properties.length.value;
  assertData(
    length <= maximum &&
      Object.keys(properties).length === length + 1 &&
      Object.getOwnPropertySymbols(value).length === 0,
    `${name} must be a bounded dense data array`,
  );
  const result = [];
  for (let index = 0; index < length; index++) {
    const property = properties[index];
    assertData(
      property && Object.hasOwn(property, "value") && property.enumerable,
      `${name} cannot contain accessors`,
    );
    result.push(property.value);
  }
  return result;
}

function selectors(value, name) {
  const values =
    typeof value === "string" ? [value] : dataArray(value, 8, name);
  assertData(!!values.length, `${name} must contain 1–8 CSS selectors`);
  assertData(
    values.every(
      (item) =>
        typeof item === "string" &&
        !!item.trim().length &&
        item.length <= 2048 &&
        !item.includes("\0"),
    ),
    `${name} contains an invalid or oversized selector`,
  );
  return typeof value === "string" ? value : values;
}

/**
 * Validate and copy only data; this never invokes a supplied accessor/toJSON.
 *
 * @param {object} value Adapter descriptor to validate and copy.
 */
export function validateSearchAdapter(value) {
  const properties = object(value, TOP_KEYS, "Adapter");
  const read = (key) => properties[key]?.value;
  const id = read("id");
  const name = read("name");
  const version = read("version");
  assertData(
    typeof id === "string" && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(id),
    "Adapter id is invalid",
  );
  assertData(
    typeof name === "string" && !!name.trim().length && name.length <= 120,
    "Adapter name is invalid",
  );
  assertData(
    Number.isSafeInteger(version) && version > 0,
    "Adapter version must be a positive integer",
  );
  const origins = dataArray(read("origins"), 8, "Adapter origins");
  assertData(!!origins.length, "Adapter requires 1–8 exact origins");
  for (const origin of origins) {
    assertData(typeof origin === "string", "Adapter origin must be a string");
    let url;
    try {
      url = new URL(origin);
    } catch {
      fail("Adapter origin is invalid");
    }
    assertData(
      typeof origin === "string" &&
        ["http:", "https:"].includes(url.protocol) &&
        url.origin === origin &&
        !url.username &&
        !url.password,
      "Adapter origins must be exact HTTP(S) origins without credentials or paths",
    );
  }
  const paths = dataArray(read("paths"), 16, "Adapter paths");
  assertData(
    !!paths.length &&
      paths.every(
        (path) =>
          typeof path === "string" &&
          path.startsWith("/") &&
          path.length <= 256 &&
          !/[?#\\\0]/.test(path),
      ),
    "Adapter paths must be bounded URL path prefixes",
  );
  const rows = read("rows");
  assertData(typeof rows === "string", "Adapter rows must be a CSS selector");
  const result = {
    id,
    name,
    version,
    origins: [...new Set(origins)],
    paths: [...new Set(paths)],
    rows: selectors(rows, "rows"),
    fields: {},
  };
  const fields = object(read("fields"), null, "Adapter fields");
  assertData(
    Object.keys(fields).length >= 2 &&
      Object.keys(fields).length <= 24 &&
      Object.hasOwn(fields, "title") &&
      Object.hasOwn(fields, "url"),
    "Adapter fields must include title and url and at most 24 entries",
  );
  for (const [key, property] of Object.entries(fields)) {
    assertData(
      /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/.test(key),
      "Adapter field name is invalid",
    );
    const field = object(
      property.value,
      new Set(["selector", "attribute"]),
      "Field definition",
    );
    const definition = {};
    if (field.selector?.value !== undefined) {
      definition.selector = selectors(field.selector.value, "Field selector");
    }
    if (field.attribute?.value !== undefined) {
      const attribute = field.attribute.value;
      assertData(
        typeof attribute === "string" &&
          /^[a-zA-Z][a-zA-Z0-9:_-]{0,79}$/.test(attribute) &&
          !/^on/i.test(attribute) &&
          !["value", "srcdoc"].includes(attribute.toLowerCase()),
        "Field attribute is invalid or reads form/executable data",
      );
      definition.attribute = attribute;
    }
    result.fields[key] = definition;
  }
  for (const key of STATE_KEYS) {
    if (read(key) !== undefined) {
      result[key] = selectors(read(key), key);
    }
  }
  if (read("emptyText") !== undefined) {
    const values =
      typeof read("emptyText") === "string"
        ? [read("emptyText")]
        : dataArray(read("emptyText"), 16, "Empty-result phrases");
    assertData(
      !!values.length &&
        values.every(
          (phrase) =>
            typeof phrase === "string" && phrase.trim() && phrase.length <= 512,
        ),
      "Empty-result phrases must be bounded literal strings",
    );
    result.emptyText = values;
  }
  if (read("pagination") !== undefined) {
    const pagination = object(
      read("pagination"),
      PAGINATION_KEYS,
      "Pagination",
    );
    result.pagination = {};
    for (const [key, property] of Object.entries(pagination)) {
      if (key === "mode") {
        assertData(
          ["append", "replace"].includes(property.value),
          "Pagination mode must be append or replace",
        );
        result.pagination.mode = property.value;
      } else if (key === "nextAction" || key === "previousAction") {
        assertData(
          ["click", "navigate"].includes(property.value),
          "Pager action must be click or navigate",
        );
        result.pagination[key] = property.value;
      } else {
        result.pagination[key] = selectors(property.value, `Pagination ${key}`);
      }
    }
  }
  assertData(
    JSON.stringify(result).length <= 65536,
    "Adapter exceeds the configuration size limit",
  );
  return result;
}

function freeze(value) {
  if (value && typeof value === "object") {
    Object.values(value).forEach(freeze);
    Object.freeze(value);
  }
  return value;
}

export const BUILTIN_SEARCH_ADAPTERS = freeze(
  definitions.map(validateSearchAdapter),
);

export function allowedSearchURL(adapter, value) {
  try {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      adapter.origins.includes(url.origin) &&
      adapter.paths.some(
        (prefix) =>
          prefix === "/" ||
          url.pathname === prefix ||
          url.pathname.startsWith(prefix.endsWith("/") ? prefix : `${prefix}/`),
      )
    );
  } catch {
    return false;
  }
}

export function findSearchAdapter(url) {
  return (
    BUILTIN_SEARCH_ADAPTERS.find((adapter) => allowedSearchURL(adapter, url)) ??
    null
  );
}

function cleanText(value, maximum = 4096) {
  return typeof value === "string"
    ? value.replace(/\s+/g, " ").trim().slice(0, maximum)
    : "";
}

function httpURL(value, baseURL) {
  if (typeof value !== "string" || !value.trim() || value.length > 8192) {
    return null;
  }
  try {
    let url = new URL(value, baseURL);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      return null;
    }
    // Read known result redirects as data; never request the target to resolve it.
    if (
      /(?:^|\.)duckduckgo\.com$/.test(url.hostname) &&
      url.pathname === "/l/"
    ) {
      const target = url.searchParams.get("uddg");
      if (target) {
        url = new URL(target);
      }
    } else if (
      /^(?:www\.)?google\.(?:com|co\.jp)$/.test(url.hostname) &&
      url.pathname === "/url"
    ) {
      const target = url.searchParams.get("q") ?? url.searchParams.get("url");
      if (target) {
        url = new URL(target);
      }
    }
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    ) {
      return null;
    }
    return url.href;
  } catch {
    return null;
  }
}

function price(value, baseURL) {
  const text = cleanText(value, 160);
  let currency = null;
  let amount = null;
  const japanese = /(?:^|\.)(?:amazon\.co\.jp|jp\.mercari\.com)$/.test(
    new URL(baseURL).hostname,
  );
  if ((japanese && /[¥￥円]/.test(text)) || /\bJPY\b/.test(text)) {
    currency = "JPY";
    const match = text.match(
      /(?:[¥￥]\s*|\bJPY\s*)([\d,]+)(?![\d.,])|([\d,]+)\s*円/,
    );
    if (match && /^\d{1,3}(?:,\d{3})*$|^\d+$/.test(match[1] ?? match[2])) {
      amount = Number((match[1] ?? match[2]).replaceAll(",", ""));
    }
  } else {
    const match = text.match(
      /\b(USD|EUR|GBP)\s*([\d,]+(?:\.\d{1,2})?)(?![\d.,])/,
    );
    if (match && /^(?:\d{1,3}(?:,\d{3})*|\d+)(?:\.\d{1,2})?$/.test(match[2])) {
      currency = match[1];
      amount = Number(match[2].replaceAll(",", ""));
    }
  }
  if (
    !Number.isFinite(amount) ||
    amount < 0 ||
    amount > Number.MAX_SAFE_INTEGER
  ) {
    amount = null;
  }
  // Ranges, old/new prices and installment figures are not one exact price.
  if ((text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).length !== 1) {
    amount = null;
  }
  return { text, amount, currency };
}

/**
 * Normalize bounded plain extraction records into an interoperable result list.
 *
 * @param {Array<object>} items Extracted plain result records.
 * @param {string} baseURL Actual search document URL for relative links.
 * @param {number} limit Maximum number of normalized results.
 */
export function normalizeSearchItems(items, baseURL, limit = 50) {
  const records = dataArray(items, 200, "Adapter result records");
  assertData(
    Number.isInteger(limit) && limit >= 1 && limit <= 100,
    "Result limit must be from 1 to 100",
  );
  assertData(typeof baseURL === "string", "Result base URL must be a string");
  let base;
  try {
    base = new URL(baseURL);
  } catch {
    fail("Result base URL is invalid");
  }
  assertData(
    ["http:", "https:"].includes(base.protocol),
    "Result base URL must use HTTP(S)",
  );
  const result = [];
  const seen = new Set();
  for (const item of records) {
    const properties = object(item, null, "Result record");
    const read = (key) => properties[key]?.value;
    const title = cleanText(read("title"), 1000);
    let url = httpURL(read("url"), base.href);
    const id = cleanText(read("id"), 200);
    if (!title || !url) {
      continue;
    }
    if (/(?:^|\.)amazon\.co\.jp$/.test(new URL(url).hostname)) {
      const asin = /^[A-Z0-9]{10}$/.test(id)
        ? id
        : new URL(url).pathname.match(
            /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/,
          )?.[1];
      if (asin) {
        url = `https://www.amazon.co.jp/dp/${asin}`;
      }
    }
    const image = httpURL(read("image"), base.href);
    const type = read("type") === "image" ? "image" : null;
    const key = type === "image" ? image || id || url : url;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const priceText = cleanText(read("priceText"), 160);
    const entry = {
      id: id || url,
      position: result.length + 1,
      type: type || (priceText ? "product" : "web"),
      title,
      url,
    };
    for (const field of ["snippet", "rating"]) {
      const text = cleanText(read(field), field === "snippet" ? 2000 : 160);
      if (text) {
        entry[field] = text;
      }
    }
    if (priceText) {
      entry.price = price(priceText, base.href);
      entry.priceText = priceText;
    }
    if (image) {
      entry.image = image;
    }
    if (typeof read("sponsored") === "boolean") {
      entry.sponsored = read("sponsored");
    } else if (cleanText(read("sponsored"), 160)) {
      entry.sponsored = true;
    }
    result.push(entry);
    if (result.length === limit) {
      break;
    }
  }
  return result;
}
