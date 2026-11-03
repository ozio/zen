// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import {
  allowedSearchURL,
  validateSearchAdapter,
} from "resource:///modules/zen/mcp/ZenMcpSearchAdapters.sys.mjs";

const LIMITS = Object.freeze({
  elements: 50000,
  roots: 32,
  queries: 16000,
  textNodes: 200000,
  textCharacters: 4096,
  items: 100,
  pages: 100,
});
const OMIT_TEXT = new Set([
  "script",
  "style",
  "template",
  "noscript",
  "input",
  "textarea",
  "select",
  "iframe",
  "object",
]);

function broken(message) {
  const error = new Error(message);
  error.code = "search_adapter_broken";
  throw error;
}

function list(value) {
  if (value === undefined) {
    return [];
  }
  return typeof value === "string" ? [value] : value;
}

function visible(node, win) {
  if (
    !node ||
    node.hidden ||
    node.closest?.('[hidden], [aria-hidden="true"]')
  ) {
    return false;
  }
  const style = win.getComputedStyle(node);
  return (
    style.display !== "none" &&
    !["hidden", "collapse"].includes(style.visibility) &&
    Array.from(node.getClientRects()).some(
      (rect) => rect.width > 0 && rect.height > 0,
    )
  );
}

function disabled(node) {
  return (
    node.disabled === true ||
    node.hasAttribute("disabled") ||
    node.getAttribute("aria-disabled") === "true" ||
    node.closest?.("[inert]")
  );
}

function collectRoots(doc) {
  const roots = [doc];
  let elements = 0;
  for (let index = 0; index < roots.length; index++) {
    const nodes = roots[index].querySelectorAll("*");
    elements += nodes.length;
    if (elements > LIMITS.elements) {
      broken(
        "Search document exceeds the element budget; narrow the adapter or inspect the site",
      );
    }
    for (const node of nodes) {
      if (node.shadowRoot) {
        roots.push(node.shadowRoot);
        if (roots.length > LIMITS.roots) {
          broken("Search document exceeds the open-shadow-root budget");
        }
      }
    }
  }
  return roots;
}

function text(node, budget, max = LIMITS.textCharacters) {
  if (!node || OMIT_TEXT.has(node.localName)) {
    return "";
  }
  const walker = node.ownerDocument.createTreeWalker(node, 4);
  const chunks = [];
  let characters = 0;
  for (let child = walker.nextNode(); child; child = walker.nextNode()) {
    if (++budget.textNodes > LIMITS.textNodes) {
      broken("Search extraction exceeds the text-node budget");
    }
    let include = true;
    let ancestors = 0;
    for (
      let parent = child.parentElement;
      parent;
      parent = parent.parentElement
    ) {
      if (++ancestors > 128) {
        broken("Search text exceeds the element-depth budget");
      }
      let styleHidden = budget.hiddenText.get(parent);
      if (styleHidden === undefined) {
        const style = budget.win.getComputedStyle(parent);
        styleHidden =
          style.display === "none" ||
          ["hidden", "collapse"].includes(style.visibility);
        budget.hiddenText.set(parent, styleHidden);
      }
      if (
        OMIT_TEXT.has(parent.localName) ||
        parent.hidden ||
        parent.getAttribute("aria-hidden") === "true" ||
        styleHidden
      ) {
        include = false;
        break;
      }
      if (parent === node) {
        break;
      }
    }
    if (include) {
      const part = (child.nodeValue || "").slice(0, max - characters);
      chunks.push(part);
      characters += part.length;
      if (characters === max) {
        break;
      }
    }
  }
  return chunks.join(" ").replace(/\s+/g, " ").trim();
}

function number(node, budget) {
  if (!node) {
    return null;
  }
  const value = text(node, budget, 256).normalize("NFKC").trim();
  // Counts with "about", ranges, compact units, or multiple numbers are not
  // exact totals. Return null instead of manufacturing precision.
  const match = value.match(
    /^(?:Page\s+|ページ\s*)?([\d]+(?:[,\s][\d]{3})*)(?:\s*(?:results?|pages?|件|ページ))?$/i,
  );
  if (!match) {
    return null;
  }
  const result = Number(match[1].replace(/[,\s]/g, ""));
  return Number.isSafeInteger(result) && result >= 0 ? result : null;
}

function signature(value) {
  // Stability marker, not a security digest. Input is already size bounded.
  const source = JSON.stringify(value);
  let hash = 2166136261;
  for (let index = 0; index < source.length; index++) {
    hash = Math.imul(hash ^ source.charCodeAt(index), 16777619);
  }
  return `${source.length}:${(hash >>> 0).toString(16)}`;
}

function awaitingAppendWindow(offset, matchedRows) {
  return offset > 0 && matchedRows > 0 && offset >= matchedRows;
}

function discoveredPages({ paging, roots, query, win, budget, adapter, url }) {
  const pages = [];
  const pageNumbers = new Set();
  for (const selector of list(paging.pages)) {
    for (const root of roots) {
      for (const node of query(root, selector)) {
        if (pages.length === LIMITS.pages) {
          break;
        }
        if (!visible(node, win) || disabled(node)) {
          continue;
        }
        const pageNumber = number(node, budget);
        const link = node.getAttribute("href");
        if (
          pageNumber === null ||
          pageNumber < 1 ||
          pageNumbers.has(pageNumber) ||
          !link
        ) {
          continue;
        }
        let href;
        try {
          href = new URL(link, url).href;
        } catch {
          continue;
        }
        if (allowedSearchURL(adapter, href)) {
          pageNumbers.add(pageNumber);
          pages.push({ number: pageNumber, href, selector });
        }
      }
    }
  }
  return pages;
}

/**
 * Read a bounded projection in the trusted content actor, never page eval.
 *
 * @param {Window} win Explicit actor content window.
 * @param {object} definition Validated adapter descriptor.
 * @param {number} limit Maximum returned records, independently of stability sampling.
 * @param {number} offset Rendered result rows consumed by earlier bounded windows.
 */
export function snapshotSearchDocument(
  win,
  definition,
  limit = 50,
  offset = 0,
) {
  const adapter = validateSearchAdapter(definition);
  if (!Number.isInteger(limit) || limit < 1 || limit > LIMITS.items) {
    broken("Search extraction limit must be from 1 to 100");
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 10000) {
    broken("Search extraction offset must be from 0 to 10000");
  }
  const doc = win.document;
  const url = doc.documentURI;
  if (!allowedSearchURL(adapter, url)) {
    broken("Search document is outside the adapter's allowed origins or paths");
  }
  const roots = collectRoots(doc);
  const budget = { queries: 0, textNodes: 0, hiddenText: new WeakMap(), win };
  const query = (root, selector) => {
    if (++budget.queries > LIMITS.queries) {
      broken("Search extraction exceeds the selector-query budget");
    }
    try {
      return root.querySelectorAll(selector);
    } catch {
      broken(
        "Search adapter contains a CSS selector unsupported by this browser",
      );
    }
    return [];
  };
  const first = (
    selectors,
    searchRoots = roots,
    predicate = (node) => visible(node, win),
  ) => {
    for (const selector of list(selectors)) {
      for (const root of searchRoots) {
        for (const node of query(root, selector)) {
          if (predicate(node)) {
            return { node, selector };
          }
        }
      }
    }
    return null;
  };
  const fieldValue = (row, field) => {
    for (const selector of field.selector === undefined
      ? [null]
      : list(field.selector)) {
      const nodes = selector === null ? [row] : query(row, selector);
      for (const node of nodes) {
        if (OMIT_TEXT.has(node.localName)) {
          continue;
        }
        const value =
          field.attribute === undefined
            ? text(node, budget)
            : (node.getAttribute(field.attribute) || "")
                .slice(
                  0,
                  field.attribute === "href" || field.attribute === "src"
                    ? 8192
                    : LIMITS.textCharacters,
                )
                .trim();
        if (value) {
          return value;
        }
      }
    }
    return "";
  };
  const control = (selectors, action) => {
    for (const selector of list(selectors)) {
      for (const root of roots) {
        for (const node of query(root, selector)) {
          if (!visible(node, win) || disabled(node)) {
            continue;
          }
          const link = node.getAttribute("href");
          let href = null;
          if (link !== null) {
            try {
              const candidate = new URL(link, url);
              if (!allowedSearchURL(adapter, candidate.href)) {
                continue;
              }
              href = candidate.href;
            } catch {
              continue;
            }
          } else if (
            !["button", "input"].includes(node.localName) &&
            node.getAttribute("role") !== "button"
          ) {
            continue;
          }
          return { selector, href, ...(action ? { action } : {}) };
        }
      }
    }
    return null;
  };
  const paging = adapter.pagination ?? {};
  const pagination = {
    mode: paging.mode ?? "replace",
    currentPage: number(first(paging.currentPage)?.node, budget),
    totalPages: number(first(paging.totalPages)?.node, budget),
    totalResults: number(first(paging.totalResults)?.node, budget),
    next: control(paging.next, paging.nextAction),
    previous: control(paging.previous, paging.previousAction),
    pages: discoveredPages({ paging, roots, query, win, budget, adapter, url }),
  };
  let state = "loading";
  const items = [];
  let matchedRows = 0;
  let truncated = false;
  const seenRows = new Set();
  if (first(adapter.challenge)) {
    state = "challenge";
  } else if (first(adapter.login)) {
    state = "login";
  } else {
    for (const root of roots) {
      for (const row of query(root, adapter.rows)) {
        if (!visible(row, win) || seenRows.has(row)) {
          continue;
        }
        seenRows.add(row);
        matchedRows++;
        if (matchedRows <= offset) {
          continue;
        }
        if (items.length === LIMITS.items) {
          truncated = true;
          continue;
        }
        const item = {};
        for (const [key, field] of Object.entries(adapter.fields)) {
          const value = fieldValue(row, field);
          if (value) {
            item[key] = value;
          }
        }
        items.push(item);
      }
    }
    if (first(adapter.loading)) {
      state = "loading";
    } else if (items.some((item) => item.title && item.url)) {
      state = "ready";
    } else if (
      first(adapter.empty, roots, (node) => {
        if (!visible(node, win)) {
          return false;
        }
        if (!adapter.emptyText) {
          return true;
        }
        const content = text(node, budget).normalize("NFKC").toLowerCase();
        return adapter.emptyText.some((phrase) =>
          content.includes(phrase.normalize("NFKC").toLowerCase()),
        );
      })
    ) {
      state = "empty";
    } else if (awaitingAppendWindow(offset, matchedRows)) {
      // A More action may still be fetching its next window. Existing rows
      // are evidence of a valid adapter, not a broken layout or empty search.
      state = "loading";
    } else if (matchedRows || doc.readyState === "complete") {
      state = "broken";
    }
  }
  const documentId = String(
    win.windowGlobalChild?.innerWindowId ??
      win.windowUtils.currentInnerWindowID,
  );
  return {
    url,
    documentId,
    state,
    items: items.slice(0, limit),
    pagination,
    matchedRows,
    offset,
    nextOffset: offset + Math.min(items.length, limit),
    hasMoreRows: matchedRows > offset + Math.min(items.length, limit),
    truncated: truncated || items.length > limit,
    signature: signature({
      url,
      state,
      items,
      pagination,
      matchedRows,
      offset,
    }),
  };
}
