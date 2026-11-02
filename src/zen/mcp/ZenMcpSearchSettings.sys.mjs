// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

import { validateSearchAdapter } from "resource:///modules/zen/mcp/ZenMcpSearchAdapters.sys.mjs";

const PREF = "zen.mcp.search.adapters";
const MAX_STORE_BYTES = 262144;
const MAX_ADAPTER_BYTES = 65536;
const MAX_TRANSFORM_LENGTH = 8192;
const MAX_ENGINES = 256;

function fail(message) {
  const error = new Error(message);
  error.code = "search_settings_invalid";
  throw error;
}

function plain(value) {
  // Preferences and ES modules can have distinct realms. A plain object's
  // prototype is either null or the Object prototype of its own realm.
  const prototype =
    value && typeof value === "object"
      ? Object.getPrototypeOf(value)
      : undefined;
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    (prototype === null || Object.getPrototypeOf(prototype) === null)
  );
}

function bytes(value) {
  return new TextEncoder().encode(value).length;
}

function engineKey(engineId) {
  if (
    typeof engineId !== "string" ||
    !engineId.length ||
    engineId.length > 256 ||
    Array.from(engineId).some((character) => {
      const code = character.charCodeAt(0);
      return code < 32 || code === 127;
    })
  ) {
    fail("A search engine ID of 1–256 printable characters is required");
  }
  return engineId;
}

function configCopy(value) {
  if (
    !plain(value) ||
    Object.keys(value).some(
      (key) => !["enabled", "adapter", "transformSource"].includes(key),
    ) ||
    typeof value.enabled !== "boolean"
  ) {
    fail(
      "Search settings require enabled and optional adapter/transformSource fields",
    );
  }
  const result = { enabled: value.enabled };
  if (value.adapter !== undefined) {
    let encoded;
    try {
      encoded = JSON.stringify(value.adapter);
    } catch {
      fail("The adapter must be finite JSON data");
    }
    if (!encoded || bytes(encoded) > MAX_ADAPTER_BYTES) {
      fail("The adapter exceeds the 64 KiB limit");
    }
    result.adapter = validateSearchAdapter(JSON.parse(encoded));
  }
  if (value.transformSource !== undefined) {
    if (
      typeof value.transformSource !== "string" ||
      value.transformSource.length > MAX_TRANSFORM_LENGTH
    ) {
      fail("The transform must be JavaScript text of at most 8192 characters");
    }
    if (value.transformSource.trim()) {
      // Never evaluate editor contents in the preferences or browser principal.
      // Syntax and execution are checked by the restricted search worker.
      result.transformSource = value.transformSource;
    }
  }
  return result;
}

/** Persist per-engine overrides, independent of SearchService URL templates. */
export class SearchSettingsStore {
  constructor(prefs) {
    this.prefs = prefs;
  }

  _read() {
    const source = this.prefs.getStringPref(PREF, "");
    if (!source) {
      return { version: 1, engines: Object.create(null) };
    }
    if (bytes(source) > MAX_STORE_BYTES) {
      fail("Saved search settings exceed the 256 KiB limit");
    }
    let value;
    try {
      value = JSON.parse(source);
    } catch {
      fail("Saved search settings are invalid JSON");
    }
    if (
      !plain(value) ||
      value.version !== 1 ||
      Object.keys(value).some((key) => !["version", "engines"].includes(key)) ||
      !plain(value.engines) ||
      Object.keys(value.engines).length > MAX_ENGINES
    ) {
      fail("Saved search settings have an unsupported format");
    }
    const engines = Object.create(null);
    for (const [id, config] of Object.entries(value.engines)) {
      engines[engineKey(id)] = configCopy(config);
    }
    return { version: 1, engines };
  }

  async get(engineId) {
    const value = this._read().engines[engineKey(engineId)];
    return value ? configCopy(value) : null;
  }

  async set(engineId, config) {
    const id = engineKey(engineId);
    const copy = configCopy(config);
    const value = this._read();
    value.engines[id] = copy;
    if (Object.keys(value.engines).length > MAX_ENGINES) {
      fail("At most 256 search engines can have custom settings");
    }
    const source = JSON.stringify(value);
    if (bytes(source) > MAX_STORE_BYTES) {
      fail("Search settings exceed the 256 KiB limit");
    }
    this.prefs.setStringPref(PREF, source);
    return configCopy(copy);
  }

  async remove(engineId) {
    const id = engineKey(engineId);
    const value = this._read();
    const removed = Object.hasOwn(value.engines, id);
    if (removed) {
      delete value.engines[id];
      if (Object.keys(value.engines).length) {
        this.prefs.setStringPref(PREF, JSON.stringify(value));
      } else {
        this.prefs.clearUserPref(PREF);
      }
    }
    return { removed };
  }
}

export const ZenMcpSearchSettings = new SearchSettingsStore(Services.prefs);
