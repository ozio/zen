// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

/* global ChromeUtils, Services */
/* exported gZenSearchMcpPane */

var gZenSearchMcpPane = {
  _initialized: false,
  _disposed: false,
  _busy: false,
  _generation: 0,
  _listeners: [],
  _engines: [],
  _selectedId: null,
  _drafts: new Map(),
  _client: null,
  _controller: null,
  _provider: null,

  register() {
    if (this._registered || this._disposed) {
      return;
    }
    this._registered = true;
    // Firefox's redesigned SettingPane initializes its own groups rather than
    // calling gSearchPane.init(). Scope the notification to this preferences
    // window so opening Search elsewhere cannot initialize this editor.
    Services.obs.addObserver(this, "search-pane-loaded");
    this._paneObserving = true;
    this._listen(window, "pagehide", () => this.destroy());
    this._listen(document, "paneshown", (event) => {
      const category = event.detail?.category;
      if (this._modernMounted && category && category !== "paneSearchResults") {
        this._element("zenMcpSearchGroup").hidden = category !== "paneSearch";
      }
    });
  },

  _listen(target, type, callback) {
    target.addEventListener(type, callback);
    this._listeners.push({ target, type, callback });
  },

  _mountModern() {
    const pane = document.querySelector(
      'setting-pane[data-category="paneSearch"]',
    );
    const parent = pane?.parentElement;
    const template = this._element("template-paneSearch");
    const group =
      this._element("zenMcpSearchGroup") ??
      template?.content.querySelector("#zenMcpSearchGroup");
    if (!group || parent?.id !== "mainPrefPane") {
      return false;
    }
    // Keep the extension outside SettingPane's Lit-managed render subtree.
    // Move only our group; the rest of the classic template stays inactive.
    if (
      group.parentElement !== parent ||
      group.previousElementSibling !== pane
    ) {
      parent.insertBefore(group, pane.nextSibling);
    }
    this._modernMounted = true;
    const category = window.gLastCategory?.category;
    group.hidden = category ? category !== "paneSearch" : pane.hidden;
    return true;
  },

  _modules() {
    if (!this._imports) {
      this._imports = {
        ...ChromeUtils.importESModule(
          "resource:///modules/zen/mcp/ZenMcpSearchSettings.sys.mjs",
        ),
        ...ChromeUtils.importESModule(
          "resource:///modules/zen/mcp/ZenMcpSearchAdapters.sys.mjs",
        ),
        ...ChromeUtils.importESModule(
          "moz-src:///toolkit/components/search/SearchService.sys.mjs",
        ),
      };
    }
    return this._imports;
  },

  _element(id) {
    return document.getElementById(id);
  },

  _message(key) {
    const ru = Services.locale.appLocaleAsBCP47.startsWith("ru");
    const messages = {
      title: ["MCP search results", "Результаты поиска для MCP"],
      description: [
        "Extract structured results from normal background tabs. Search addresses stay in Search Shortcuts above.",
        "Получение результатов из обычных фоновых вкладок. Адреса поиска используются из списка поисковых сокращений выше.",
      ],
      engine: ["Search engine", "Поисковая система"],
      enabled: [
        "Allow MCP search with this engine",
        "Разрешить поиск через MCP",
      ],
      adapter: ["Extraction rules (JSON)", "Правила извлечения (JSON)"],
      transform: [
        "Result transformation (JavaScript, optional)",
        "Преобразование результатов (JavaScript, необязательно)",
      ],
      transformHelp: [
        "A synchronous function rows => rows. It receives extracted data only; browser, network and storage APIs are unavailable. At most 8192 characters.",
        "Синхронная функция rows => rows. Получает только извлечённые данные, без доступа к браузеру, сети и хранилищам. Не более 8192 символов.",
      ],
      save: ["Save", "Сохранить"],
      reset: ["Restore built-in adapter", "Восстановить встроенный адаптер"],
      query: ["Test query", "Проверочный запрос"],
      test: ["Save and test", "Сохранить и проверить"],
      preview: ["Result / diagnostics", "Результат / диагностика"],
      saved: [
        "Saved. User rules are preserved across browser updates.",
        "Сохранено. Пользовательские правила сохраняются при обновлении браузера.",
      ],
      restored: [
        "Built-in settings restored.",
        "Встроенные настройки восстановлены.",
      ],
      dirty: [
        "Unsaved changes. Testing saves the current rules first.",
        "Есть несохранённые изменения. Проверка сначала сохраняет текущие правила.",
      ],
      noEngines: [
        "No search engines are configured.",
        "Нет настроенных поисковых систем.",
      ],
      unsupported: [
        "No built-in adapter. Add extraction rules to support this engine.",
        "Встроенного адаптера нет. Для поддержки этой системы добавьте правила извлечения.",
      ],
      disabled: [
        "MCP search is disabled for this engine.",
        "Поиск MCP для этой системы выключен.",
      ],
      running: [
        "Searching in a temporary background tab…",
        "Поиск во временной фоновой вкладке…",
      ],
      noQuery: ["Enter a test query.", "Введите проверочный запрос."],
      mcpDisabled: [
        "Enable the MCP server in Settings → MCP before testing.",
        "Для проверки включите сервер в Настройки → MCP.",
      ],
      noWindow: [
        "The browser window for these settings is unavailable.",
        "Окно браузера для этих настроек недоступно.",
      ],
      invalidJSON: [
        "Extraction rules must be valid JSON.",
        "Правила извлечения должны быть корректным JSON.",
      ],
      custom: ["custom", "изменён пользователем"],
    };
    return messages[key]?.[ru ? 1 : 0] ?? key;
  },

  async init() {
    if (this._initialized || this._disposed) {
      await this._initPromise;
      return;
    }
    const group = this._element("zenMcpSearchGroup");
    if (!group) {
      return;
    }
    this._initialized = true;
    for (const element of group.querySelectorAll("[data-zen-search-message]")) {
      element.textContent = this._message(element.dataset.zenSearchMessage);
    }
    const listen = (target, type, callback) =>
      this._listen(target, type, callback);
    listen(this._element("zenMcpSearchEngine"), "change", () => {
      this._rememberDraft();
      void this._run(() =>
        this._selectEngine(this._element("zenMcpSearchEngine").value),
      );
    });
    for (const id of [
      "zenMcpSearchEnabled",
      "zenMcpSearchAdapter",
      "zenMcpSearchTransform",
    ]) {
      listen(this._element(id), "input", () => {
        this._rememberDraft();
        this._status(this._message("dirty"));
      });
    }
    listen(this._element("zenMcpSearchSave"), "click", () => {
      void this._run(async () => {
        await this._save();
        this._status(this._message("saved"));
      });
    });
    listen(this._element("zenMcpSearchReset"), "click", () => {
      void this._run(async () => {
        const id = this._selectedId;
        await this._modules().ZenMcpSearchSettings.remove(id);
        this._drafts.delete(id);
        await this._selectEngine(id);
        this._status(this._message("restored"));
      });
    });
    listen(this._element("zenMcpSearchTest"), "click", () => {
      void this._run(() => this._test());
    });
    Services.obs.addObserver(this, "browser-search-engine-modified");
    this._observing = true;
    this._initPromise = this._run(() => this._refreshEngines());
    await this._initPromise;
  },

  observe(subject, topic) {
    if (this._disposed) {
      return;
    }
    if (topic === "search-pane-loaded") {
      if (subject === window && this._mountModern()) {
        void this.init();
      }
      return;
    }
    if (topic !== "browser-search-engine-modified" || !this._initialized) {
      return;
    }
    if (!this._busy && !this._disposed) {
      this._rememberDraft();
      void this._run(() => this._refreshEngines());
    } else {
      this._refreshPending = true;
    }
  },

  async _refreshEngines() {
    const engines = await this._modules().SearchService.getVisibleEngines();
    if (this._disposed) {
      return;
    }
    this._engines = engines;
    const select = this._element("zenMcpSearchEngine");
    select.replaceChildren();
    for (const engine of engines) {
      const option = document.createElementNS(
        "http://www.w3.org/1999/xhtml",
        "option",
      );
      option.value = engine.id;
      option.textContent = engine.name;
      select.appendChild(option);
    }
    const id = engines.some((engine) => engine.id === this._selectedId)
      ? this._selectedId
      : engines[0]?.id;
    if (id) {
      select.value = id;
      await this._selectEngine(id);
    } else {
      this._selectedId = null;
      this._status(this._message("noEngines"));
    }
  },

  _builtin(engine) {
    try {
      const submission = engine.getSubmission(
        "zen-mcp-adapter-check",
        null,
        "searchbar",
      );
      return this._modules().findSearchAdapter(submission?.uri?.spec) ?? null;
    } catch {
      return null;
    }
  },

  async _selectEngine(id) {
    const generation = ++this._generation;
    const engine = this._engines.find((item) => item.id === id);
    if (!engine) {
      return;
    }
    const config = await this._modules().ZenMcpSearchSettings.get(id);
    if (this._disposed || generation !== this._generation) {
      return;
    }
    this._selectedId = id;
    const builtin = this._builtin(engine);
    const draft = this._drafts.get(id);
    const adapter = config?.adapter ?? builtin;
    this._element("zenMcpSearchEnabled").checked =
      draft?.enabled ?? config?.enabled ?? true;
    this._element("zenMcpSearchAdapter").value =
      draft?.adapter ?? (adapter ? JSON.stringify(adapter, null, 2) : "");
    this._element("zenMcpSearchTransform").value =
      draft?.transformSource ?? config?.transformSource ?? "";
    this._element("zenMcpSearchOutput").textContent = "";
    this._element("zenMcpSearchAdapterStatus").textContent = builtin
      ? `${builtin.name} · ${builtin.version}${config?.adapter ? ` · ${this._message("custom")}` : ""}`
      : this._message("unsupported");
    this._status(draft ? this._message("dirty") : "");
  },

  _rememberDraft() {
    if (this._selectedId && !this._disposed) {
      this._drafts.set(this._selectedId, {
        enabled: this._element("zenMcpSearchEnabled").checked,
        adapter: this._element("zenMcpSearchAdapter").value,
        transformSource: this._element("zenMcpSearchTransform").value,
      });
    }
  },

  async _save() {
    const engine = this._engines.find((item) => item.id === this._selectedId);
    if (!engine) {
      throw new Error(this._message("noEngines"));
    }
    const source = this._element("zenMcpSearchAdapter").value.trim();
    const config = {
      enabled: this._element("zenMcpSearchEnabled").checked,
      transformSource: this._element("zenMcpSearchTransform").value,
    };
    if (source) {
      let descriptor;
      try {
        descriptor = JSON.parse(source);
      } catch {
        throw new Error(this._message("invalidJSON"));
      }
      // Saving an unchanged built-in descriptor must not freeze its version.
      const builtin = this._builtin(engine);
      if (JSON.stringify(descriptor) !== JSON.stringify(builtin)) {
        config.adapter = descriptor;
      }
    }
    await this._modules().ZenMcpSearchSettings.set(engine.id, config);
    this._drafts.delete(engine.id);
    await this._selectEngine(engine.id);
  },

  async _test() {
    const query = this._element("zenMcpSearchQuery").value.trim();
    if (!query) {
      throw new Error(this._message("noQuery"));
    }
    if (!this._element("zenMcpSearchEnabled").checked) {
      throw new Error(this._message("disabled"));
    }
    const { ZenMcpService: service } = ChromeUtils.importESModule(
      "resource:///modules/zen/mcp/ZenMcpService.sys.mjs",
    );
    await service.init();
    if (!service.getStatus().enabled || !service.searchTools) {
      throw new Error(this._message("mcpDisabled"));
    }
    const browser = window.browsingContext?.top?.embedderElement;
    const win = browser?.ownerGlobal ?? browser?.documentGlobal;
    if (!win || !service.getWindows().includes(win)) {
      throw new Error(this._message("noWindow"));
    }
    await this._save();
    if (this._disposed) {
      return;
    }
    const provider = service.searchTools;
    const client = { id: `search-settings-${Services.uuid.generateUUID()}` };
    const controller = new AbortController();
    this._provider = provider;
    this._client = client;
    this._controller = controller;
    this._status(this._message("running"));
    let result;
    try {
      const response = await provider.execute(
        "zen_search",
        {
          instanceId: service.instanceId,
          action: "start",
          windowId: service.windowId(win),
          engineId: this._selectedId,
          query,
          limit: 10,
        },
        client,
        controller.signal,
      );
      result = response?.__mcpResult ? response.structuredContent : response;
      if (!this._disposed) {
        this._element("zenMcpSearchOutput").textContent = JSON.stringify(
          result,
          null,
          2,
        ).slice(0, 131072);
        this._status(
          result?.error
            ? `${result.error.code}: ${result.error.message}`.slice(0, 2048)
            : "",
          !!result?.error,
        );
      }
    } finally {
      try {
        if (result?.searchId) {
          await provider.execute(
            "zen_search",
            {
              instanceId: service.instanceId,
              action: "close",
              searchId: result.searchId,
            },
            client,
          );
        }
      } finally {
        await provider.cleanup(client.id);
        if (this._client === client) {
          this._provider = this._client = this._controller = null;
        }
      }
    }
  },

  _status(text, error = false) {
    const element = this._element("zenMcpSearchStatus");
    element.textContent = text;
    element.setAttribute("role", error ? "alert" : "status");
  },

  _updateDisabled() {
    const noEngine = !this._selectedId;
    this._element("zenMcpSearchEngine").disabled =
      this._busy || !this._engines.length;
    for (const id of [
      "zenMcpSearchEnabled",
      "zenMcpSearchAdapter",
      "zenMcpSearchTransform",
      "zenMcpSearchSave",
      "zenMcpSearchReset",
      "zenMcpSearchQuery",
      "zenMcpSearchTest",
    ]) {
      this._element(id).disabled = this._busy || noEngine;
    }
  },

  async _run(operation) {
    if (this._busy || this._disposed) {
      return;
    }
    this._busy = true;
    this._updateDisabled();
    try {
      await operation();
    } catch (error) {
      if (!this._disposed) {
        this._status(
          `${error.code ? `${error.code}: ` : ""}${String(error.message ?? error)}`.slice(
            0,
            2048,
          ),
          true,
        );
      }
    } finally {
      this._busy = false;
      if (!this._disposed) {
        this._updateDisabled();
        if (this._refreshPending) {
          this._refreshPending = false;
          void this._run(() => this._refreshEngines());
        }
      }
    }
  },

  destroy() {
    if (this._disposed) {
      return;
    }
    this._disposed = true;
    this._generation++;
    this._controller?.abort();
    if (this._client && this._provider) {
      void this._provider.cleanup(this._client.id).catch(() => {});
    }
    for (const { target, type, callback } of this._listeners) {
      target.removeEventListener(type, callback);
    }
    this._listeners = [];
    this._drafts.clear();
    if (this._observing) {
      Services.obs.removeObserver(this, "browser-search-engine-modified");
      this._observing = false;
    }
    if (this._paneObserving) {
      Services.obs.removeObserver(this, "search-pane-loaded");
      this._paneObserving = false;
    }
  },
};

gZenSearchMcpPane.register();
