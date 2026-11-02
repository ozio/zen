// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Validate syntax with SpiderMonkey before inserting a function into a worker
// module. Imports are rejected structurally, not by searching source text.
export function validateTransformSource(source, parse) {
  if (typeof source !== "string" || !source.trim() || source.length > 8192) {
    throw new Error("Transform must be a function of at most 8192 characters");
  }
  const tree = parse(`(${source}\n)`, { loc: false });
  const fn = tree.body?.[0]?.expression;
  if (
    tree.body?.length !== 1 ||
    !["FunctionExpression", "ArrowFunctionExpression"].includes(fn?.type) ||
    fn.async ||
    fn.generator
  ) {
    throw new Error("Transform must be one synchronous function: rows => rows");
  }
  const queue = [tree];
  for (let index = 0; index < queue.length; index++) {
    const node = queue[index];
    if (
      queue.length > 16384 ||
      /^(Import|Export)/.test(node.type ?? "") ||
      node.type === "MetaProperty" ||
      node.type === "CallImport" ||
      (node.type === "CallExpression" && node.callee?.type === "Import")
    ) {
      throw new Error(
        "Transform cannot import code or exceed the syntax limit",
      );
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        queue.push(...value.filter((item) => item && typeof item === "object"));
      } else if (value && typeof value === "object") {
        queue.push(value);
      }
    }
  }
  return source;
}

export function transformWorkerSource(source, parse) {
  validateTransformSource(source, parse);
  return `
    import { lockdown } from "resource:///modules/zen/mcp/ZenMcpLambdaWorker.sys.mjs";
    import { serveSearchTransform } from "resource:///modules/zen/mcp/ZenMcpSearchWorker.sys.mjs";
    lockdown();
    serveSearchTransform(\n(${source}\n)\n);
  `;
}

// Capture transport before lockdown; it is not exposed to the transform realm.
const workerGlobal = globalThis;
const send = workerGlobal.postMessage?.bind(workerGlobal);
const listen = workerGlobal.addEventListener?.bind(workerGlobal);

export function serveSearchTransform(transform) {
  listen(
    "message",
    (event) => {
      try {
        const freeze = (item) => {
          if (item && typeof item === "object") {
            Object.values(item).forEach(freeze);
            Object.freeze(item);
          }
          return item;
        };
        const items = transform(freeze(event.data));
        if (
          !Array.isArray(items) ||
          items.length > 100 ||
          new TextEncoder().encode(JSON.stringify(items)).length > 262144
        ) {
          throw new Error(
            "Transform must return at most 100 bounded result objects",
          );
        }
        send({ items });
      } catch {
        send({
          error:
            "Search transform failed or returned invalid data; repair the adapter in Search settings",
        });
      }
    },
    { once: true },
  );
}
