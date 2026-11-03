// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import {
  McpToolError,
  makeTool,
  requireValue,
  schema,
  uuid,
} from "resource:///modules/zen/mcp/ZenMcpUtils.sys.mjs";
import {
  allowedSearchURL,
  findSearchAdapter,
  normalizeSearchItems,
  validateSearchAdapter,
} from "resource:///modules/zen/mcp/ZenMcpSearchAdapters.sys.mjs";
import { ZenMcpSearchSettings } from "resource:///modules/zen/mcp/ZenMcpSearchSettings.sys.mjs";
import { transformWorkerSource } from "resource:///modules/zen/mcp/ZenMcpSearchWorker.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  SearchService: "moz-src:///toolkit/components/search/SearchService.sys.mjs",
  Reflect: "moz-src:///toolkit/components/reflect/reflect.sys.mjs",
});

function createWorker(source) {
  const name = `zen-search-transform-${uuid()}`;
  const handler = Services.io
    .getProtocolHandler("resource")
    .QueryInterface(Ci.nsIResProtocolHandler);
  const blob = URL.createObjectURL(
    new Blob([source], { type: "text/javascript" }),
  );
  const cleanup = () => {
    handler.setSubstitution(name, null);
    URL.revokeObjectURL(blob);
  };
  try {
    handler.setSubstitution(name, Services.io.newURI(blob));
    // A standard Worker has no ChromeWorker ctypes FFI. The entry module removes
    // ambient capabilities before evaluating structurally validated local code.
    const worker = new Worker(`resource://${name}/`, { type: "module" });
    const terminate = worker.terminate.bind(worker);
    worker.terminate = () => {
      try {
        terminate();
      } finally {
        cleanup();
      }
    };
    return worker;
  } catch (error) {
    cleanup();
    throw error;
  }
}

function fail(code, message) {
  throw new McpToolError(code, message);
}

function ownerWindow(tab) {
  return tab.ownerGlobal ?? tab.documentGlobal;
}
function tabTakenOver(session) {
  return (
    session.takenOver ||
    ownerWindow(session.tab)?.gBrowser.selectedTab === session.tab ||
    session.tab.pinned ||
    session.tab.hasAttribute("zen-essential")
  );
}
function awaitingDocument(tab, url) {
  const documentURL =
    tab.linkedBrowser?.browsingContext?.currentWindowGlobal?.documentURI?.spec;
  return (
    !url ||
    url === "about:blank" ||
    documentURL === "about:blank" ||
    (documentURL && documentURL !== url)
  );
}
function searchErrorCode(error) {
  if (error.code === "operation_timeout") {
    return "search_timeout";
  }
  if (error.code === "target_changed") {
    return "search_target_changed";
  }
  return typeof error.code === "string" ? error.code : "search_failed";
}
function aborted(signal) {
  requireValue(!signal?.aborted, "cancelled", "Search was cancelled");
}
function boundedInteger(value, min, max, field) {
  requireValue(
    Number.isInteger(value) && value >= min && value <= max,
    "invalid_argument",
    `${field} must be from ${min} to ${max}`,
  );
  return value;
}
function pause(ms, signal) {
  aborted(signal);
  return new Promise((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", cancel);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const cancel = () => {
      clearTimeout(timer);
      reject(new McpToolError("cancelled", "Search was cancelled"));
    };
    signal?.addEventListener("abort", cancel, { once: true });
  });
}

function abortable(promise, signal) {
  return new Promise((resolve, reject) => {
    const cancel = () =>
      reject(new McpToolError("cancelled", "Search was cancelled"));
    signal.addEventListener("abort", cancel, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        signal.removeEventListener("abort", cancel);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", cancel);
        reject(error);
      },
    );
    if (signal.aborted) {
      cancel();
    }
  });
}

export class ZenMcpSearchTools {
  constructor(service, options = {}) {
    this.service = service;
    this.searchService = options.searchService ?? lazy.SearchService;
    this.settings = options.settings ?? ZenMcpSearchSettings;
    this.createWorker = options.createWorker ?? createWorker;
    this.parse =
      options.parse ?? ((source) => lazy.Reflect.parse(source, { loc: false }));
    this.now = options.now ?? Date.now;
    this.ttl = options.sessionTTL ?? 180000;
    this.pollInterval = options.pollInterval ?? 200;
    this.settleMs = options.settleMs ?? 1000;
    this.workerTimeout = options.workerTimeout ?? 2000;
    this.sessions = new Map();
    this.workers = new Set();
    this.closed = false;
  }

  getTools() {
    return (this.tools ??= [
      makeTool(
        "zen_search_engines",
        "List configured search engines and enabled result adapters. Unsupported engines are explicitly identified. Search URLs remain in native Search settings.",
        {},
        [],
        {
          readOnly: true,
          outputSchema: {
            properties: { items: { type: "array", items: schema.object } },
          },
        },
      ),
      makeTool(
        "zen_search",
        "Search in an owned background tab using the selected engine and existing container session. start needs windowId/engineId/query; next/previous/page/close need searchId; page requires an observed page number. Results include real pager links/counts when available, otherwise null. Sessions expire and close unchanged owned tabs after three minutes; keepTab preserves the tab on close. Errors explicitly identify broken adapters, login, challenges and timeouts. Navigation is performed once; inspect errors before retrying.",
        {
          action: schema.enum("start", "next", "previous", "page", "close"),
          windowId: schema.string,
          engineId: schema.string,
          query: schema.string,
          spaceId: schema.string,
          containerId: schema.integer,
          searchId: schema.string,
          page: { type: "integer", minimum: 1 },
          limit: { type: "integer", minimum: 1, maximum: 100 },
          timeoutMs: { type: "integer", minimum: 1000, maximum: 60000 },
          keepTab: schema.boolean,
        },
        [],
        {
          outputSchema: {
            properties: {
              searchId: schema.string,
              engineId: schema.string,
              adapterId: schema.string,
              adapterVersion: { type: ["number", "string"] },
              tabId: schema.string,
              pageUrl: schema.string,
              capturedAt: schema.string,
              expiresAt: schema.string,
              status: schema.string,
              items: { type: "array", items: schema.object },
              pagination: schema.object,
              partial: schema.boolean,
              closed: schema.boolean,
              error: {
                type: "object",
                properties: {
                  code: schema.string,
                  message: schema.string,
                  stage: schema.string,
                  repairable: schema.boolean,
                },
                required: ["code", "message"],
              },
            },
          },
        },
      ),
    ]);
  }

  async engineConfig(engine) {
    const override = await this.settings.get(engine.id);
    const submission = engine.getSubmission(
      "zen-mcp-adapter-probe",
      null,
      "searchbar",
    );
    const adapter =
      override?.adapter ?? findSearchAdapter(submission?.uri?.spec);
    return {
      override,
      adapter: adapter ? validateSearchAdapter(adapter) : null,
    };
  }

  async listEngines() {
    const engines = await this.searchService.getVisibleEngines();
    const items = [];
    for (const engine of engines) {
      try {
        const { override, adapter } = await this.engineConfig(engine);
        items.push({
          engineId: engine.id,
          name: engine.name,
          aliases: engine.aliases ?? [],
          supported: !!adapter,
          enabled: !!adapter && override?.enabled !== false,
          adapterId: adapter?.id ?? null,
          adapterVersion: adapter?.version ?? null,
          customized: !!override,
          operations: adapter
            ? ["start", "next", "previous", "page", "close"]
            : [],
        });
      } catch {
        items.push({
          engineId: engine.id,
          name: engine.name,
          supported: false,
          enabled: false,
          error: {
            code: "search_adapter_broken",
            message:
              "Invalid adapter settings; repair or reset this engine in Search settings",
          },
        });
      }
    }
    return { instanceId: this.service.instanceId, items };
  }

  async prepareSession(args, client, controller) {
    requireValue(
      typeof args.query === "string" &&
        args.query.trim() &&
        args.query.length <= 4096,
      "invalid_query",
      "query must contain 1..4096 characters",
    );
    const engines = await abortable(
      this.searchService.getVisibleEngines(),
      controller.signal,
    );
    const engine = engines.find((item) => item.id === args.engineId);
    requireValue(
      engine,
      "search_engine_unknown",
      "Choose an engineId from zen_search_engines",
    );
    const { override, adapter } = await abortable(
      this.engineConfig(engine),
      controller.signal,
    );
    requireValue(
      adapter && override?.enabled !== false,
      "search_adapter_unsupported",
      "This engine has no enabled result adapter; configure it in Search settings",
    );
    if (override?.transformSource) {
      try {
        transformWorkerSource(override.transformSource, this.parse);
      } catch {
        fail(
          "search_adapter_broken",
          "Transform syntax is invalid or imports code; repair it in Search settings",
        );
      }
    }
    const submission = engine.getSubmission(args.query, null, "searchbar");
    requireValue(
      submission && allowedSearchURL(adapter, submission.uri.spec),
      "search_adapter_broken",
      "Search URL no longer matches this adapter; repair the adapter in Search settings",
    );
    requireValue(
      this.sessions.size < 32 &&
        [...this.sessions.values()].filter((s) => s.clientId === client.id)
          .length < 8,
      "search_session_limit",
      "Close a previous search session before opening another",
    );
    aborted(controller.signal);
    const created = await this.service.browserTools.tabAction(
      {
        action: "create",
        windowId: args.windowId,
        spaceId: args.spaceId,
        containerId: args.containerId,
        url: "about:blank",
        lazy: false,
        select: false,
      },
      controller.signal,
    );
    const tab = this.service.getTab(created.tab.tabId);
    const session = {
      id: uuid(),
      clientId: client.id,
      windowId: created.tab.windowId,
      tabId: created.tab.tabId,
      tab,
      containerId: created.tab.containerId,
      spaceId: created.tab.spaceId,
      engineId: engine.id,
      adapter,
      transformSource: override?.transformSource,
      keepTab: args.keepTab === true,
      expiresAt: this.now() + this.ttl,
      expectedURL: "about:blank",
      documentId: null,
      snapshot: null,
      pageNumber: 1,
      running: controller,
      seenPages: new Map(),
      seenItems: new Set(),
      lastActionUncertain: false,
      captureOffset: 0,
      processedOffset: 0,
      pendingItems: [],
    };
    this.sessions.set(session.id, session);
    const tabContainer = ownerWindow(tab)?.gBrowser.tabContainer;
    const onSelect = (event) => {
      if (event.target === tab) {
        session.takenOver = true;
      }
    };
    tabContainer?.addEventListener("TabSelect", onSelect);
    session.ownershipCleanup = () =>
      tabContainer?.removeEventListener("TabSelect", onSelect);
    return { session, submission };
  }

  async continueSession(args, session, client, signal, limit) {
    requireValue(
      session.snapshot && !session.failed,
      "search_target_changed",
      "This session has no usable completed result; start a new search after resolving its error",
    );
    const action = args.action;
    let changedFrom = null;
    this.assertTarget(session);
    requireValue(
      !session.lastActionUncertain,
      "search_target_changed",
      "The preceding navigation had an uncertain outcome; inspect the tab or start a new search before continuing",
    );
    const current = await this.waitForResults(
      session,
      client,
      signal,
      limit,
      60000,
      null,
    );
    const append = current.pagination?.mode === "append";
    const identities = (snapshot) =>
      snapshot.items.map((item) => item.id || [item.title, item.url]);
    const previousItems = identities(session.snapshot);
    requireValue(
      current.documentId === session.documentId &&
        (!append ||
          JSON.stringify(identities(current).slice(0, previousItems.length)) ===
            JSON.stringify(previousItems)),
      "search_target_changed",
      "Search results changed since the previous response; start a new search",
    );
    if (append && action === "next") {
      if (session.pendingItems.length) {
        session.returnPending = true;
        session.pendingSnapshot = current;
        session.pageNumber++;
        return null;
      }
      requireValue(
        session.processedOffset < 10000,
        "search_result_limit",
        "This session reached its 10000-row scan budget; refine the query or start another search",
      );
      if (current.matchedRows > session.processedOffset) {
        session.captureOffset = session.processedOffset;
        session.pageNumber++;
        return current;
      }
    }
    let target;
    if (action === "page") {
      requireValue(
        current.pagination?.mode !== "append",
        "search_page_unavailable",
        "This adapter appends result batches and does not expose numbered pages; use next or inspect its tab",
      );
      const page = boundedInteger(args.page, 1, 1000000, "page");
      if (page === session.pageNumber) {
        target = { same: true };
      } else {
        target =
          current.pagination?.pages?.find((item) => item.number === page) ??
          (current.pagination?.mode !== "append"
            ? session.seenPages.get(page)
            : null);
      }
    } else {
      target = current.pagination?.[action];
    }
    requireValue(
      target,
      "search_page_unavailable",
      "The requested page is not available in the observed pager; no navigation was performed",
    );
    if (!target.same) {
      changedFrom = current;
      session.lastActionUncertain = true;
      if (append) {
        session.captureOffset = action === "next" ? session.processedOffset : 0;
      }
      await this.advance(session, target, client, signal);
      session.pageNumber =
        action === "page"
          ? args.page
          : Math.max(1, session.pageNumber + (action === "next" ? 1 : -1));
    }
    return changedFrom;
  }

  async finishResults(session, snapshot, limit, changedFrom, signal) {
    this.assertTarget(session);
    requireValue(
      snapshot.url === session.expectedURL,
      "search_target_changed",
      "The search document no longer belongs to this navigation",
    );
    session.navigationCleanup?.();
    session.lastActionUncertain = false;
    session.snapshot = snapshot;
    session.documentId = snapshot.documentId;
    session.expectedURL = snapshot.url;
    session.pageNumber = snapshot.pagination?.currentPage ?? session.pageNumber;
    session.seenPages.set(session.pageNumber, {
      number: session.pageNumber,
      href: snapshot.url,
    });
    const returningPending = session.returnPending;
    session.returnPending = false;
    let items = returningPending ? session.pendingItems : snapshot.items;
    if (session.transformSource && !returningPending) {
      items = await this.transform(items, session.transformSource, signal);
    }
    this.assertTarget(session);
    items = normalizeSearchItems(items, snapshot.url, 100);
    requireValue(
      snapshot.state !== "ready" || session.transformSource || !!items.length,
      "search_adapter_broken",
      "The adapter matched rows but extracted no valid titles/URLs; repair its field selectors in Search settings",
    );
    if (snapshot.pagination?.mode === "append") {
      const itemKey = (item) =>
        item.type === "image" ? item.image || item.id || item.url : item.url;
      const fresh = items.filter(
        (item) => !session.seenItems.has(itemKey(item)),
      );
      requireValue(
        !changedFrom ||
          snapshot.documentId !== changedFrom.documentId ||
          fresh.length ||
          session.transformSource,
        "search_result_limit",
        "No additional result records fit in this adapter's bounded snapshot; inspect the tab or refine the query",
      );
      items =
        returningPending ||
        (changedFrom && snapshot.documentId === changedFrom.documentId)
          ? fresh
          : items;
      if (!returningPending) {
        session.processedOffset =
          snapshot.nextOffset ?? session.captureOffset + snapshot.items.length;
      }
      session.pendingItems = items.slice(limit);
      for (const item of items.slice(0, limit)) {
        session.seenItems.add(itemKey(item));
      }
    }
    const truncated = items.length > limit;
    items = items
      .slice(0, limit)
      .map((item, index) => ({ ...item, position: index + 1 }));
    session.expiresAt = this.now() + this.ttl;
    return {
      instanceId: this.service.instanceId,
      searchId: session.id,
      engineId: session.engineId,
      adapterId: session.adapter.id,
      adapterVersion: session.adapter.version,
      tabId: session.tabId,
      pageUrl: snapshot.url,
      capturedAt: new Date(this.now()).toISOString(),
      expiresAt: new Date(session.expiresAt).toISOString(),
      status: snapshot.state === "empty" ? "empty" : "ready",
      items,
      pagination: {
        ...snapshot.pagination,
        ...(snapshot.pagination?.mode === "append" &&
        (session.pendingItems.length ||
          snapshot.matchedRows > session.processedOffset)
          ? { next: { kind: "buffer" } }
          : {}),
        currentPage: snapshot.pagination?.currentPage ?? null,
        batchNumber: session.pageNumber,
      },
      partial: !!snapshot.truncated || truncated,
    };
  }

  async execute(name, args, client, signal) {
    requireValue(!this.closed, "server_stopped", "Search service stopped");
    requireValue(
      typeof client?.id === "string",
      "invalid_client",
      "An authenticated client is required",
    );
    aborted(signal);
    this.prune();
    if (name === "zen_search_engines") {
      return this.listEngines();
    }
    requireValue(name === "zen_search", "unknown_tool", "Unknown search tool");
    const action = args.action ?? "start";
    requireValue(
      ["start", "next", "previous", "page", "close"].includes(action),
      "invalid_action",
      "Unknown search action",
    );
    const limit = boundedInteger(args.limit ?? 20, 1, 100, "limit");
    const timeout = boundedInteger(
      args.timeoutMs ?? 30000,
      1000,
      60000,
      "timeoutMs",
    );
    requireValue(
      args.keepTab === undefined || typeof args.keepTab === "boolean",
      "invalid_argument",
      "keepTab must be boolean",
    );
    let session;
    let stage = "configuration",
      changedFrom = null;
    const controller = new AbortController();
    const operationDeadline = this.now() + timeout;
    let deadlineExpired = false;
    const deadlineTimer = setTimeout(() => {
      deadlineExpired = true;
      controller.abort();
    }, timeout);
    const cancel = () => controller.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      if (action === "start") {
        const prepared = await this.prepareSession(args, client, controller);
        session = prepared.session;
        const { submission } = prepared;
        aborted(controller.signal);
        stage = "navigation";
        this.enableRendering(session);
        session.expectedURL = submission.uri.spec;
        this.trackNavigation(session, session.expectedURL);
        // Match native search-bar navigation, including SameSite=Strict auth
        // cookies. The URI is already restricted to this adapter's HTTP(S) site.
        session.tab.linkedBrowser.loadURI(
          Services.io.newURI(session.expectedURL),
          {
            triggeringPrincipal:
              Services.scriptSecurityManager.getSystemPrincipal(),
            postData: submission.postData ?? null,
          },
        );
      } else {
        const owned = this.sessions.get(args.searchId);
        requireValue(
          owned && owned.clientId === client.id,
          "search_session_expired",
          "Search session is missing, expired or belongs to another client; start a new search",
        );
        session = owned;
        requireValue(
          !session.running,
          "search_busy",
          "This search already has an operation in progress",
        );
        if (action === "close") {
          if (args.keepTab !== undefined) {
            session.keepTab = args.keepTab;
          }
          const closed = this.release(session);
          return {
            instanceId: this.service.instanceId,
            searchId: session.id,
            closed,
            status: closed ? "closed" : "tab_preserved",
          };
        }
        session.running = controller;
        stage = "pagination";
        changedFrom = await this.continueSession(
          args,
          session,
          client,
          controller.signal,
          limit,
        );
      }
      aborted(controller.signal);
      stage = "readiness";
      const snapshot = session.returnPending
        ? session.pendingSnapshot
        : await this.waitForResults(
            session,
            client,
            controller.signal,
            limit,
            Math.max(1, operationDeadline - this.now()),
            changedFrom,
          );
      session.pendingSnapshot = null;
      stage = "transform";
      return await this.finishResults(
        session,
        snapshot,
        limit,
        changedFrom,
        controller.signal,
      );
    } catch (cause) {
      let error = cause;
      if (deadlineExpired) {
        error =
          session?.lastObservation?.state === "broken"
            ? new McpToolError(
                "search_adapter_broken",
                "The loaded page does not match this adapter; repair its selectors in Search settings",
              )
            : new McpToolError(
                "search_timeout",
                "Search exceeded its overall time budget; inspect the tab before retrying a navigation",
              );
      } else if (controller.signal.aborted || error.code === "cancelled") {
        if (session) {
          this.release(session);
        }
        throw new McpToolError(
          "cancelled",
          "Search cancelled; its unchanged background tab was released",
        );
      }
      if (session) {
        session.expiresAt = this.now() + this.ttl;
      }
      if (error.code === "search_target_changed") {
        session?.navigationCleanup?.();
      }
      const code = searchErrorCode(error);
      if (
        session &&
        ["search_adapter_broken", "search_failed"].includes(code)
      ) {
        session.failed = true;
      }
      const data = {
        instanceId: this.service.instanceId,
        ...(session
          ? {
              searchId: session.id,
              engineId: session.engineId,
              adapterId: session.adapter.id,
              adapterVersion: session.adapter.version,
              tabId: session.tabId,
              pageUrl: session.expectedURL,
              expiresAt: new Date(session.expiresAt).toISOString(),
            }
          : { engineId: args.engineId }),
        error: {
          code,
          message:
            typeof error.code === "string"
              ? error.message
              : "Browser search failed at this stage; inspect its tab or report the integration error",
          stage,
          repairable: code === "search_adapter_broken",
        },
      };
      // Keep structured diagnostics and MCP isError together. Callers never
      // mistake a broken adapter for a successful empty result.
      return {
        __mcpResult: true,
        isError: true,
        structuredContent: data,
        content: [{ type: "text", text: JSON.stringify(data) }],
      };
    } finally {
      this.restoreRendering(session);
      clearTimeout(deadlineTimer);
      signal?.removeEventListener("abort", cancel);
      if (session?.running === controller) {
        session.running = null;
      }
    }
  }

  assertTarget(session) {
    let tab;
    try {
      tab = this.service.getTab(session.tabId);
    } catch {
      fail(
        "search_target_changed",
        "Search tab was closed; start a new search",
      );
    }
    if (
      session.takenOver ||
      ownerWindow(tab)?.gBrowser.selectedTab === tab ||
      tab.pinned ||
      tab.hasAttribute("zen-essential")
    ) {
      session.takenOver = true;
      fail(
        "search_target_changed",
        "The search tab was selected or pinned by the user; it is preserved and no longer owned by this search",
      );
    }
    const owned =
      tab === session.tab &&
      this.service.windowId(ownerWindow(tab)) === session.windowId &&
      Number(tab.getAttribute("usercontextid") || 0) === session.containerId &&
      tab.getAttribute("zen-workspace-id") === session.spaceId &&
      tab.linkedBrowser.currentURI.spec === session.expectedURL;
    if (!owned) {
      session.takenOver = true;
      fail(
        "search_target_changed",
        "Search tab was moved or navigated outside this session; it will be preserved",
      );
    }
  }

  trackNavigation(session, targetURL) {
    session.navigationCleanup?.();
    const browser = session.tab.linkedBrowser;
    if (!browser.addProgressListener) {
      return;
    }
    const listener = {
      QueryInterface: ChromeUtils.generateQI([
        "nsIWebProgressListener",
        "nsISupportsWeakReference",
      ]),
      onStateChange() {},
      onProgressChange() {},
      onStatusChange() {},
      onSecurityChange() {},
      onContentBlockingEvent() {},
      onLocationChange(progress, request, location, flags) {
        if (!progress.isTopLevel) {
          return;
        }
        let original;
        try {
          original = request?.QueryInterface(Ci.nsIChannel)?.originalURI?.spec;
        } catch {}
        const sameDocument =
          flags & Ci.nsIWebProgressListener.LOCATION_CHANGE_SAME_DOCUMENT;
        let extendedSubmission = false;
        try {
          const initial = new URL(targetURL);
          const source = new URL(original);
          // Some sites restart the request with extra tracking parameters
          // before an HTTP redirect (Google adds sei before /sorry/). Keep
          // every submitted query value intact; changed queries/pages are
          // separate navigation and must not become our cleanup target.
          extendedSubmission =
            !!initial.search &&
            initial.origin === source.origin &&
            initial.pathname === source.pathname &&
            [...new Set(initial.searchParams.keys())].every(
              (key) =>
                JSON.stringify(initial.searchParams.getAll(key)) ===
                JSON.stringify(source.searchParams.getAll(key)),
            );
        } catch {}
        // Follow only this navigation's redirect chain. Same-document SPA
        // changes while the owned background navigation settles are included;
        // unrelated later user navigation never becomes our cleanup target.
        if (
          !session.takenOver &&
          (original === targetURL ||
            extendedSubmission ||
            (sameDocument &&
              ownerWindow(session.tab)?.gBrowser.selectedTab !== session.tab))
        ) {
          session.expectedURL = location.spec;
        }
      },
    };
    browser.addProgressListener(listener);
    session.navigationCleanup = () => {
      try {
        browser.removeProgressListener(listener);
      } catch {}
      session.navigationCleanup = null;
    };
  }

  async collect(session, client, signal, _limit) {
    this.enableRendering(session);
    const result = await this.service.pageTools.query(
      session.tabId,
      undefined,
      "searchSnapshot",
      { adapter: session.adapter, limit: 100, offset: session.captureOffset },
      client,
      signal,
    );
    if (
      session.captureOffset &&
      session.documentId &&
      result.documentId !== session.documentId
    ) {
      session.captureOffset = session.processedOffset = 0;
      session.pendingItems = [];
      return this.collect(session, client, signal, _limit);
    }
    return result;
  }

  enableRendering(session) {
    const browser = session.tab.linkedBrowser;
    if (typeof browser.docShellIsActive !== "boolean") {
      return;
    }
    session.rendering ??= {
      browser,
      active: browser.docShellIsActive,
      layers: browser.renderLayers,
    };
    // Background documents otherwise defer painting, IntersectionObserver and
    // hydrated pagers. Activate only this owned operation without selecting it.
    browser.docShellIsActive = true;
  }

  restoreRendering(session) {
    const rendering = session?.rendering;
    if (!rendering) {
      return;
    }
    session.rendering = null;
    if (ownerWindow(session.tab)?.gBrowser.selectedTab === session.tab) {
      return;
    }
    try {
      rendering.browser.docShellIsActive = rendering.active;
      if (typeof rendering.layers === "boolean") {
        rendering.browser.renderLayers = rendering.layers;
      }
    } catch {
      // Cancellation may already have destroyed the owned background browser.
    }
  }

  async waitForResults(session, client, signal, limit, timeout, changedFrom) {
    const deadline = this.now() + timeout;
    let previous = null,
      stableSince = this.now(),
      last = null;
    while (this.now() < deadline) {
      aborted(signal);
      if (tabTakenOver(session)) {
        this.assertTarget(session);
      }
      const url = session.tab.linkedBrowser?.currentURI?.spec;
      if (awaitingDocument(session.tab, url)) {
        await pause(this.pollInterval, signal);
        continue;
      }
      this.assertTarget(session);
      if (
        url &&
        url !== "about:blank" &&
        !allowedSearchURL(session.adapter, url)
      ) {
        if (/\/signin|\/login|accounts\.google\./i.test(url)) {
          fail(
            "search_login_required",
            "This search needs website login; inspect the search tab",
          );
        }
        if (/captcha|\/sorry\//i.test(url)) {
          fail(
            "search_challenge",
            "Website challenge requires attention in the search tab",
          );
        }
        fail(
          "search_target_changed",
          "Search redirected outside the adapter's allowed site; inspect its tab",
        );
      }
      try {
        last = await this.collect(session, client, signal, limit);
        this.assertTarget(session);
        session.lastObservation = last;
      } catch (error) {
        if (
          ![
            "document_unavailable",
            "stale_document",
            "target_changed",
            "tab_unloaded",
            "operation_timeout",
          ].includes(error.code)
        ) {
          throw error;
        }
        await pause(this.pollInterval, signal);
        continue;
      }
      if (last.state === "challenge") {
        fail(
          "search_challenge",
          "Website challenge requires attention in the search tab",
        );
      }
      if (last.state === "login") {
        fail(
          "search_login_required",
          "Website login is required; inspect the search tab",
        );
      }
      if (last.signature !== previous) {
        previous = last.signature;
        stableSince = this.now();
      }
      const itemIdentity = (snapshot) =>
        JSON.stringify(
          snapshot.items.map((item) => [item.id, item.title, item.url]),
        );
      const changed =
        !changedFrom ||
        last.documentId !== changedFrom.documentId ||
        last.url !== changedFrom.url ||
        last.state === "empty" ||
        itemIdentity(last) !== itemIdentity(changedFrom);
      if (
        changedFrom &&
        !changed &&
        last.truncated &&
        last.matchedRows > changedFrom.matchedRows
      ) {
        fail(
          "search_result_limit",
          "Further appended records exceed the adapter snapshot budget; refine the query or inspect its tab",
        );
      }
      if (
        changed &&
        ["ready", "empty"].includes(last.state) &&
        this.now() - stableSince >= this.settleMs
      ) {
        return last;
      }
      await pause(this.pollInterval, signal);
    }
    if (last?.state === "broken") {
      fail(
        "search_adapter_broken",
        "The loaded page does not match this adapter's results or empty-state selectors; repair it in Search settings",
      );
    }
    return fail(
      "search_timeout",
      "Search results did not become ready before the deadline; inspect the search tab before retrying",
    );
  }

  async advance(session, target, client, signal) {
    if (target.href && target.action !== "click") {
      requireValue(
        allowedSearchURL(session.adapter, target.href),
        "search_adapter_broken",
        "Pager points outside the allowed search site; repair the adapter",
      );
      session.expectedURL = target.href;
      this.trackNavigation(session, target.href);
      await this.observeNavigation(
        this.service.pageTools.execute(
          "zen_page_navigate",
          {
            instanceId: this.service.instanceId,
            action: "navigate",
            tabId: session.tabId,
            url: target.href,
            waitUntil: "domcontentloaded",
            timeoutMs: 15000,
          },
          client,
          signal,
        ),
        signal,
      );
      return;
    }
    requireValue(
      typeof target.selector === "string",
      "search_adapter_broken",
      "Pager button has no usable selector",
    );
    this.trackNavigation(session, session.expectedURL);
    const snapshot = await this.service.pageTools.execute(
      "zen_page_snapshot",
      {
        instanceId: this.service.instanceId,
        tabId: session.tabId,
        selector: target.selector,
        limit: 2,
      },
      client,
      signal,
    );
    requireValue(
      snapshot.elements?.length === 1 &&
        snapshot.documentId === session.documentId,
      "search_target_changed",
      "Pager button changed; no click was performed",
    );
    await this.observeNavigation(
      this.service.pageTools.execute(
        "zen_page_action",
        {
          instanceId: this.service.instanceId,
          tabId: session.tabId,
          documentId: snapshot.documentId,
          snapshotId: snapshot.snapshotId,
          elementId: snapshot.elements[0].elementId,
          action: "click",
        },
        client,
        signal,
      ),
      signal,
    );
  }

  async observeNavigation(operation, signal) {
    try {
      return await operation;
    } catch (error) {
      // Navigation can commit before the actor's post-action read. Preparing
      // input can also scroll, trigger an append and hide its own control.
      // Observe that result; never repeat the navigation, scroll or click.
      if (
        !signal?.aborted &&
        [
          "document_unavailable",
          "stale_document",
          "target_changed",
          "operation_timeout",
          "unstable_element",
        ].includes(error.code)
      ) {
        return null;
      }
      throw error;
    }
  }

  async transform(items, source, signal) {
    let worker;
    try {
      worker = this.createWorker(transformWorkerSource(source, this.parse));
    } catch {
      fail(
        "search_adapter_broken",
        "Transform is not a valid synchronous function or contains forbidden imports; repair it in Search settings",
      );
    }
    this.workers.add(worker);
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error, data) => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        worker.terminate();
        this.workers.delete(worker);
        error ? reject(error) : resolve(data);
      };
      const cancel = () =>
        finish(new McpToolError("cancelled", "Search transform cancelled"));
      const timer = setTimeout(
        () =>
          finish(
            new McpToolError(
              "search_adapter_broken",
              "Search transform exceeded its time budget; repair it in Search settings",
            ),
          ),
        this.workerTimeout,
      );
      signal?.addEventListener("abort", cancel, { once: true });
      worker.onerror = () =>
        finish(
          new McpToolError(
            "search_adapter_broken",
            "Search transform failed; repair it in Search settings",
          ),
        );
      worker.onmessage = (event) => {
        const rows = event.data?.items;
        if (
          event.data?.error ||
          !Array.isArray(rows) ||
          rows.length > 100 ||
          new TextEncoder().encode(JSON.stringify(rows)).length > 262144
        ) {
          finish(
            new McpToolError(
              "search_adapter_broken",
              "Search transform returned invalid results; repair it in Search settings",
            ),
          );
        } else {
          finish(null, rows);
        }
      };
      if (signal?.aborted) {
        cancel();
      } else {
        worker.postMessage(items);
      }
    });
  }

  release(session) {
    this.sessions.delete(session.id);
    session.ownershipCleanup?.();
    session.navigationCleanup?.();
    session.running?.abort();
    if (session.keepTab) {
      return false;
    }
    try {
      this.assertTarget(session);
      const win = ownerWindow(session.tab);
      // A user who selected/pinned/moved/navigated the tab has taken ownership.
      if (
        session.tab.pinned ||
        session.tab.hasAttribute("zen-essential") ||
        win.gBrowser.selectedTab === session.tab
      ) {
        return false;
      }
      win.gBrowser.removeTab(session.tab, { animate: false });
      return true;
    } catch {
      return false;
    }
  }

  prune() {
    for (const session of this.sessions.values()) {
      if (!session.running && session.expiresAt <= this.now()) {
        this.release(session);
      }
    }
  }

  async cleanup(clientId) {
    for (const session of this.sessions.values()) {
      if (session.clientId === clientId) {
        this.release(session);
      }
    }
  }

  destroy() {
    this.closed = true;
    for (const session of this.sessions.values()) {
      this.release(session);
    }
    for (const worker of this.workers) {
      worker.terminate();
    }
    this.workers.clear();
  }
}
