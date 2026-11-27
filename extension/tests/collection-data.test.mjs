import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  ASSET_PATH,
  CollectionError,
  DATA_FORMAT,
  DATA_VERSION,
  ID_PATTERN,
  SORT_MODES,
  applyCollectionMutation,
  assertCollectionData,
  createCollectionData,
  orderedCollections,
  orderedItems,
  parseCollectionData,
  referencedAssets,
  selectContent,
  sourceUrl,
} from "../model.js";
import {
  DATA_FILE_NAME,
  DEFAULT_PREFERENCES,
  METADATA_DB_NAME,
  commitCollectionFile,
  createOperationQueue,
  directoryPermission,
  getDirectoryHandle,
  getPreferences,
  readAssetFile,
  readCollectionFile,
  rememberDirectoryHandle,
  removeUnusedAssets,
  requireDirectoryPermission,
  setPreferences,
  writeAssetFile,
} from "../storage.js";
import { rpc } from "../rpc.js";
import {
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_TIMEOUT_MS,
  captureContext,
  fetchImageBlob,
  isCollectableUrl,
  normalizeCapture,
  readDroppedContent,
  readPageMetadata,
} from "../capture.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXTENSION_DIR = path.resolve(__dirname, "..");

// ---------------------------------------------------------------------------
// Raster image fixtures
// ---------------------------------------------------------------------------
const PNG_BYTES = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82]);
const JPEG_BYTES = new Uint8Array([255, 216, 255, 224, 0, 16, 74, 70, 73, 70, 0, 1]);
const GIF87A_BYTES = new Uint8Array(Buffer.from("GIF87a\x01\x00\x01\x00\x00\x00\x00"));
const GIF89A_BYTES = new Uint8Array(Buffer.from("GIF89a\x01\x00\x01\x00\x00\x00\x00"));
const WEBP_BYTES = new Uint8Array(Buffer.from("RIFF\x1a\x00\x00\x00WEBPVP8 \x0e\x00\x00\x00"));
const ICO_BYTES = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16, 0, 0, 1, 0, 32, 0]);
const SVG_BYTES = new Uint8Array(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><rect/></svg>'));
const HTML_BYTES = new Uint8Array(Buffer.from("<!doctype html><html><body>Forbidden</body></html>"));

function makeDomException(message, name) {
  if (typeof DOMException !== "undefined") return new DOMException(message, name);
  const error = new Error(message);
  error.name = name;
  return error;
}

// ---------------------------------------------------------------------------
// In-memory FileSystemDirectoryHandle / FileSystemFileHandle mock
// ---------------------------------------------------------------------------
function createMemoryDirectory(name = "CollectionsData", options = {}) {
  const entries = new Map();
  let permission = options.permission ?? "granted";
  const stats = {
    writableCreations: [],
    abortedWrites: [],
    removedEntries: [],
  };

  function makeFileHandle(fileName, record) {
    return {
      kind: "file",
      name: fileName,
      async getFile() {
        const snapshot = new Uint8Array(record.bytes);
        return new Blob([snapshot], { type: record.type ?? "" });
      },
      async createWritable() {
        stats.writableCreations.push(fileName);
        let pending = null;
        let closed = false;
        let aborted = false;
        return {
          async write(chunk) {
            const err = options.failWrite?.(fileName, chunk);
            if (err) throw err;
            if (typeof chunk === "string") {
              pending = { bytes: new Uint8Array(Buffer.from(chunk, "utf8")), type: "application/json" };
            } else if (chunk instanceof Blob) {
              pending = { bytes: new Uint8Array(await chunk.arrayBuffer()), type: chunk.type };
            } else if (chunk instanceof Uint8Array) {
              pending = { bytes: new Uint8Array(chunk), type: "" };
            } else {
              throw new TypeError("Unsupported writable chunk");
            }
          },
          async close() {
            const err = options.failClose?.(fileName);
            if (err) throw err;
            closed = true;
            if (pending) {
              record.bytes = pending.bytes;
              record.type = pending.type;
            }
          },
          async abort() {
            if (!closed && !aborted) {
              aborted = true;
              stats.abortedWrites.push(fileName);
            }
          },
        };
      },
    };
  }

  const handle = {
    kind: "directory",
    name,
    stats,
    entries,
    setPermission(next) {
      permission = next;
    },
    seedFile(fileName, content, type = "application/json") {
      const bytes = typeof content === "string"
        ? new Uint8Array(Buffer.from(content, "utf8"))
        : new Uint8Array(content);
      entries.set(fileName, { kind: "file", bytes, type });
    },
    seedDirectory(dirName, childOptions = {}) {
      const child = createMemoryDirectory(dirName, { permission: "granted", ...childOptions });
      entries.set(dirName, { kind: "directory", handle: child });
      return child;
    },
    readRawText(fileName) {
      const entry = entries.get(fileName);
      if (!entry || entry.kind !== "file") return null;
      return Buffer.from(entry.bytes).toString("utf8");
    },
    async queryPermission() {
      return permission;
    },
    async requestPermission() {
      permission = "granted";
      return permission;
    },
    async getFileHandle(fileName, opts = {}) {
      const customErr = options.failGetFileHandle?.(fileName, opts);
      if (customErr) throw customErr;
      const existing = entries.get(fileName);
      if (existing) {
        if (existing.kind !== "file") {
          throw makeDomException(`${fileName} is a directory`, "TypeMismatchError");
        }
        return makeFileHandle(fileName, existing);
      }
      if (!opts.create) {
        throw makeDomException(`${fileName} not found`, "NotFoundError");
      }
      const created = { kind: "file", bytes: new Uint8Array(0), type: "" };
      entries.set(fileName, created);
      return makeFileHandle(fileName, created);
    },
    async getDirectoryHandle(dirName, opts = {}) {
      const customErr = options.failGetDirectoryHandle?.(dirName, opts);
      if (customErr) throw customErr;
      const existing = entries.get(dirName);
      if (existing) {
        if (existing.kind !== "directory") {
          throw makeDomException(`${dirName} is a file`, "TypeMismatchError");
        }
        return existing.handle;
      }
      if (!opts.create) {
        throw makeDomException(`${dirName} not found`, "NotFoundError");
      }
      return handle.seedDirectory(dirName);
    },
    async removeEntry(entryName) {
      const customErr = options.failRemove?.(entryName);
      if (customErr) throw customErr;
      if (!entries.has(entryName)) {
        throw makeDomException(`${entryName} not found`, "NotFoundError");
      }
      entries.delete(entryName);
      stats.removedEntries.push(entryName);
    },
  };
  return handle;
}

// ---------------------------------------------------------------------------
// In-memory IndexedDB mock
// ---------------------------------------------------------------------------
function createMemoryIndexedDB(options = {}) {
  const databases = new Map();
  let blocked = Boolean(options.blocked);

  function ensureStore(dbName) {
    if (!databases.has(dbName)) databases.set(dbName, new Map());
    return databases.get(dbName);
  }

  return {
    databases,
    setBlocked(value) {
      blocked = Boolean(value);
    },
    open(name) {
      const request = {
        result: null,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (blocked) {
          request.onblocked?.({ type: "blocked" });
          return;
        }
        const existed = databases.has(name);
        const stores = ensureStore(name);
        const db = {
          name,
          closed: false,
          objectStoreNames: {
            contains: (storeName) => stores.has(storeName),
          },
          createObjectStore(storeName) {
            if (!stores.has(storeName)) stores.set(storeName, new Map());
            return {};
          },
          transaction(storeName) {
            const storeMap = stores.get(storeName);
            const tx = {
              error: null,
              oncomplete: null,
              onabort: null,
              onerror: null,
              objectStore() {
                return {
                  get(key) {
                    const req = { result: undefined, error: null };
                    queueMicrotask(() => {
                      req.result = storeMap?.get(key);
                      tx.oncomplete?.();
                    });
                    return req;
                  },
                  put(value, key) {
                    const req = { result: key, error: null };
                    queueMicrotask(() => {
                      storeMap?.set(key, value);
                      tx.oncomplete?.();
                    });
                    return req;
                  },
                };
              },
            };
            return tx;
          },
          close() {
            this.closed = true;
          },
        };
        request.result = db;
        if (!existed) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    },
  };
}

// ---------------------------------------------------------------------------
// Lightweight DOM mocks for capture.js tests
// ---------------------------------------------------------------------------
function createMockDocument({ title = "", metaTags = [], linkTags = [], ldJson = [] }) {
  function matchesSimple(el, selector) {
    const trimmed = selector.trim();
    if (trimmed === 'script[type="application/ld+json"]') {
      return el.tagName === "SCRIPT" && el.type === "application/ld+json";
    }
    const metaMatch = trimmed.match(/^meta\[(property|name)="([^"]+)"\]$/);
    if (metaMatch) {
      return el.tagName === "META" && el[metaMatch[1]] === metaMatch[2];
    }
    if (trimmed.startsWith("link")) {
      if (el.tagName !== "LINK") return false;
      const relTokens = String(el.rel || "").toLowerCase().split(/\s+/).filter(Boolean);
      const attrs = [...trimmed.matchAll(/\[([^\]~*=^$|]+)([~*=^$|]?=)"?([^"\]]+)"?\]/g)];
      for (const [, attr, op, val] of attrs) {
        const lowerVal = val.toLowerCase();
        if (attr === "rel") {
          if (op === "~=" && !relTokens.includes(lowerVal)) return false;
          if (op === "=" && String(el.rel || "").toLowerCase() !== lowerVal) return false;
          if (op === "*=" && !String(el.rel || "").toLowerCase().includes(lowerVal)) return false;
        } else if (attr === "href") {
          if (!el.href) return false;
        }
      }
      if (/\[href\]/.test(trimmed) && !el.href) return false;
      return true;
    }
    return false;
  }

  const allElements = [
    ...metaTags.map((m) => ({ tagName: "META", ...m })),
    ...linkTags.map((l) => ({
      tagName: "LINK",
      rel: l.rel ?? "",
      type: l.type ?? "",
      sizes: l.sizes ?? "",
      href: l.href ?? "",
      getAttribute(attr) {
        return this[attr] ?? null;
      },
    })),
    ...ldJson.map((json) => ({
      tagName: "SCRIPT",
      type: "application/ld+json",
      textContent: typeof json === "string" ? json : JSON.stringify(json),
    })),
  ];

  function querySelectorAll(selector) {
    const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
    return allElements.filter((el) => parts.some((part) => matchesSimple(el, part)));
  }

  return {
    title,
    querySelector(selector) {
      return querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll,
  };
}

class MockDOMParser {
  parseFromString(html = "") {
    const src = String(html);
    const imgMatch = src.match(/<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["'][^>]*>/i);
    const altMatch = imgMatch?.[0].match(/\balt\s*=\s*["']([^"']*)["']/i);
    const aMatch = src.match(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    const stripped = src.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
    return {
      body: { textContent: stripped },
      querySelector(sel) {
        if (sel === "img[src]" && imgMatch) {
          return {
            alt: altMatch?.[1] ?? "",
            getAttribute(name) {
              return name === "src" ? imgMatch[1] : null;
            },
          };
        }
        if (sel === "a[href]" && aMatch) {
          return {
            getAttribute(name) {
              return name === "href" ? aMatch[1] : null;
            },
          };
        }
        return null;
      },
    };
  }
}

function makeTransfer(map = {}) {
  return {
    getData(type) {
      return map[type] ?? "";
    },
  };
}

// ===========================================================================
// 1. model.js tests
// ===========================================================================
test("model.js: schema validation, parseCollectionData, and sourceUrl contracts", () => {
  assert.equal(DATA_FORMAT, "edge-classic-collections");
  assert.equal(DATA_VERSION, 1);
  assert.deepEqual(SORT_MODES, ["manual", "name", "created", "used"]);

  const fresh = createCollectionData();
  assert.deepEqual(assertCollectionData(fresh), fresh);
  assert.equal(sourceUrl("https://example.com/a?b=1"), "https://example.com/a?b=1");

  assert.throws(() => sourceUrl("javascript:alert(1)"), (err) => err instanceof CollectionError && err.code === "invalid_data");
  assert.throws(() => sourceUrl("edge://settings"), (err) => err instanceof CollectionError && err.code === "invalid_data");
  assert.throws(() => parseCollectionData("{not valid json"), (err) => err instanceof CollectionError && err.code === "invalid_json");
  assert.throws(() => parseCollectionData(JSON.stringify({ format: "other-app", version: 1 })), (err) => err instanceof CollectionError && err.code === "unknown_format");
  assert.throws(() => parseCollectionData(JSON.stringify({ ...fresh, version: 2 })), (err) => err instanceof CollectionError && err.code === "unsupported_version");

  // Duplicate IDs rejected
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const dup = {
    ...fresh,
    collections: [
      { id, name: "A", createdAt: now, updatedAt: now, lastUsedAt: now, sort: "manual", items: [] },
      { id, name: "B", createdAt: now, updatedAt: now, lastUsedAt: now, sort: "manual", items: [] },
    ],
  };
  assert.throws(() => assertCollectionData(dup), (err) => err instanceof CollectionError && err.code === "invalid_data");

  // Invalid asset path rejected
  const badAsset = applyCollectionMutation(fresh, { type: "collection.create", name: "Pics" });
  const cid = badAsset.collections[0].id;
  assert.throws(
    () => applyCollectionMutation(badAsset, {
      type: "item.add",
      collectionId: cid,
      item: { type: "image", title: "Bad", sourceUrl: "https://example.com", asset: "../escape.png" },
    }),
    (err) => err instanceof CollectionError && err.code === "invalid_data",
  );
  assert.equal(ID_PATTERN.test(cid), true);
  assert.equal(ASSET_PATH.test(`assets/${cid}.png`), true);
});

test("model.js: sorting projections, collection.move to end (beforeId: null), and item.move", () => {
  let data = createCollectionData();
  data = applyCollectionMutation(data, { type: "collection.create", name: "Beta" });
  data = applyCollectionMutation(data, { type: "collection.create", name: "Alpha" });
  data = applyCollectionMutation(data, { type: "collection.create", name: "Gamma" });

  const [beta, alpha, gamma] = data.collections;
  beta.createdAt = "2026-01-01T00:00:00.000Z";
  beta.lastUsedAt = "2026-01-05T00:00:00.000Z";
  alpha.createdAt = "2026-01-03T00:00:00.000Z";
  alpha.lastUsedAt = "2026-01-02T00:00:00.000Z";
  gamma.createdAt = "2026-01-02T00:00:00.000Z";
  gamma.lastUsedAt = "2026-01-04T00:00:00.000Z";

  // Sort by name preserves manual array underneath
  const byName = applyCollectionMutation(data, { type: "collections.sort", mode: "name" });
  assert.deepEqual(orderedCollections(byName).map((c) => c.name), ["Alpha", "Beta", "Gamma"]);
  assert.deepEqual(byName.collections.map((c) => c.name), ["Beta", "Alpha", "Gamma"]);

  // Sort by created desc and used desc
  const byCreated = applyCollectionMutation(data, { type: "collections.sort", mode: "created" });
  assert.deepEqual(orderedCollections(byCreated).map((c) => c.name), ["Alpha", "Gamma", "Beta"]);
  const byUsed = applyCollectionMutation(data, { type: "collections.sort", mode: "used" });
  assert.deepEqual(orderedCollections(byUsed).map((c) => c.name), ["Beta", "Gamma", "Alpha"]);

  // Cancel sort restores manual order
  const backManual = applyCollectionMutation(byName, { type: "collections.sort", mode: "manual" });
  assert.deepEqual(orderedCollections(backManual).map((c) => c.name), ["Beta", "Alpha", "Gamma"]);

  // collection.move to end (beforeId: null) while sorted adopts displayed order then appends moved collection
  const movedToEnd = applyCollectionMutation(byName, {
    type: "collection.move",
    collectionId: alpha.id,
    beforeId: null,
  });
  assert.equal(movedToEnd.collectionSort, "manual");
  assert.deepEqual(orderedCollections(movedToEnd).map((c) => c.name), ["Beta", "Gamma", "Alpha"]);

  // collection.move before specific item
  const movedBefore = applyCollectionMutation(movedToEnd, {
    type: "collection.move",
    collectionId: alpha.id,
    beforeId: gamma.id,
  });
  assert.deepEqual(orderedCollections(movedBefore).map((c) => c.name), ["Beta", "Alpha", "Gamma"]);

  // Item moves: within collection (to end & beforeId) and across collections
  let withItems = applyCollectionMutation(movedBefore, {
    type: "item.add",
    collectionId: beta.id,
    item: { type: "page", title: "One", sourceUrl: "https://example.com/1" },
  });
  withItems = applyCollectionMutation(withItems, {
    type: "item.add",
    collectionId: beta.id,
    item: { type: "page", title: "Two", sourceUrl: "https://example.com/2" },
  });
  withItems = applyCollectionMutation(withItems, {
    type: "item.add",
    collectionId: beta.id,
    item: { type: "page", title: "Three", sourceUrl: "https://example.com/3" },
  });
  const [i1, i2, i3] = withItems.collections.find((c) => c.id === beta.id).items;

  // Move i1 to end within same collection
  const itemEnd = applyCollectionMutation(withItems, {
    type: "item.move",
    collectionId: beta.id,
    itemId: i1.id,
    beforeId: null,
  });
  assert.deepEqual(orderedItems(itemEnd.collections.find((c) => c.id === beta.id)).map((i) => i.title), ["Two", "Three", "One"]);

  // Move i3 before i2
  const itemBefore = applyCollectionMutation(itemEnd, {
    type: "item.move",
    collectionId: beta.id,
    itemId: i3.id,
    beforeId: i2.id,
  });
  assert.deepEqual(orderedItems(itemBefore.collections.find((c) => c.id === beta.id)).map((i) => i.title), ["Three", "Two", "One"]);

  // Move i2 across collections to alpha
  const crossMove = applyCollectionMutation(itemBefore, {
    type: "item.move",
    collectionId: beta.id,
    itemId: i2.id,
    destinationCollectionId: alpha.id,
    beforeId: null,
  });
  assert.deepEqual(crossMove.collections.find((c) => c.id === beta.id).items.map((i) => i.title), ["Three", "One"]);
  assert.deepEqual(crossMove.collections.find((c) => c.id === alpha.id).items.map((i) => i.title), ["Two"]);
});

test("model.js: selectContent, referencedAssets, and annotation create/update/delete", () => {
  let data = createCollectionData();
  data = applyCollectionMutation(data, { type: "collection.create", name: "Work" });
  const cid = data.collections[0].id;
  const imgAsset = `assets/${crypto.randomUUID()}.png`;
  const previewAsset = `assets/${crypto.randomUUID()}.jpg`;
  const faviconAsset = `assets/${crypto.randomUUID()}.webp`;

  data = applyCollectionMutation(data, {
    type: "item.add",
    collectionId: cid,
    item: {
      type: "page",
      title: "Docs",
      sourceUrl: "https://example.com/docs",
      previewAsset,
      faviconAsset,
    },
  });
  data = applyCollectionMutation(data, {
    type: "item.add",
    collectionId: cid,
    item: {
      type: "image",
      title: "Diagram",
      sourceUrl: "https://example.com/docs",
      asset: imgAsset,
    },
  });

  const [pageItem, imageItem] = data.collections[0].items;

  // referencedAssets includes asset, previewAsset, faviconAsset
  assert.deepEqual(referencedAssets(data), new Set([previewAsset, faviconAsset, imgAsset]));

  // selectContent scoped to single item and whole collection
  const singleScope = selectContent(data, { collectionId: cid, itemIds: [imageItem.id] });
  assert.equal(singleScope.length, 1);
  assert.deepEqual(singleScope[0].items.map((i) => i.id), [imageItem.id]);
  const allScope = selectContent(data, { collectionIds: [cid] });
  assert.deepEqual(allScope[0].items.map((i) => i.id), [pageItem.id, imageItem.id]);

  // Annotation create
  const withNote = applyCollectionMutation(data, {
    type: "item.update",
    collectionId: cid,
    itemId: pageItem.id,
    patch: {
      annotation: { text: "First note", html: "<p>First note</p>", background: "#fff4b8" },
    },
  });
  assert.deepEqual(withNote.collections[0].items[0].annotation, {
    text: "First note",
    html: "<p>First note</p>",
    background: "#fff4b8",
  });

  // Annotation update
  const updatedNote = applyCollectionMutation(withNote, {
    type: "item.update",
    collectionId: cid,
    itemId: pageItem.id,
    patch: {
      annotation: { text: "Edited note", html: "<p><strong>Edited</strong> note</p>", background: "#dcf0df" },
    },
  });
  assert.equal(updatedNote.collections[0].items[0].annotation.text, "Edited note");
  assert.equal(updatedNote.collections[0].items[0].annotation.background, "#dcf0df");

  // Annotation delete via patch: { annotation: null } removes property cleanly
  const deletedNote = applyCollectionMutation(updatedNote, {
    type: "item.update",
    collectionId: cid,
    itemId: pageItem.id,
    patch: { annotation: null },
  });
  const target = deletedNote.collections[0].items[0];
  assert.equal(Object.hasOwn(target, "annotation"), false);
  assert.equal(target.annotation, undefined);
  assert.equal(target.title, "Docs");
  assert.equal(target.previewAsset, previewAsset);
  // Persisted JSON round-trips cleanly and never contains "annotation": null
  const serialized = JSON.stringify(deletedNote);
  assert.equal(serialized.includes('"annotation":null'), false);
  assertCollectionData(parseCollectionData(serialized));

  // Deleting annotation when already absent is a clean no-op
  const deletedAgain = applyCollectionMutation(deletedNote, {
    type: "item.update",
    collectionId: cid,
    itemId: pageItem.id,
    patch: { annotation: null },
  });
  assert.equal(Object.hasOwn(deletedAgain.collections[0].items[0], "annotation"), false);

  // Invalid annotation rejected
  assert.throws(
    () => applyCollectionMutation(deletedNote, {
      type: "item.update",
      collectionId: cid,
      itemId: pageItem.id,
      patch: { annotation: { text: "bad", html: "<p>bad</p>", background: "red" } },
    }),
    (err) => err instanceof CollectionError && err.code === "invalid_data",
  );
});

// ===========================================================================
// 2. storage.js tests
// ===========================================================================
test("storage.js: unknown collections.json protection and TypeMismatchError / NotFoundError localization", async () => {
  // Unknown JSON format is refused without opening a writable stream
  const unknownDir = createMemoryDirectory("UserDir");
  const originalUnknown = JSON.stringify({ app: "not-ours", items: [1, 2, 3] });
  unknownDir.seedFile(DATA_FILE_NAME, originalUnknown);

  await assert.rejects(
    () => readCollectionFile(unknownDir),
    (err) => err instanceof CollectionError && err.code === "unknown_format",
  );
  await assert.rejects(
    () => commitCollectionFile(unknownDir, createCollectionData()),
    (err) => err instanceof CollectionError && err.code === "unknown_format",
  );
  assert.equal(unknownDir.stats.writableCreations.length, 0);
  assert.equal(unknownDir.readRawText(DATA_FILE_NAME), originalUnknown);

  // TypeMismatchError when collections.json is a subdirectory
  const mismatchDir = createMemoryDirectory("MismatchDir");
  mismatchDir.seedDirectory(DATA_FILE_NAME);
  await assert.rejects(
    () => readCollectionFile(mismatchDir),
    (err) => err instanceof CollectionError && err.code === "type_mismatch" && /collections\.json/.test(err.message) && /[\u4e00-\u9fff]/.test(err.message),
  );
  await assert.rejects(
    () => commitCollectionFile(mismatchDir, createCollectionData()),
    (err) => err instanceof CollectionError && err.code === "type_mismatch" && /[\u4e00-\u9fff]/.test(err.message),
  );

  // TypeMismatchError when assets is a plain file
  const assetsFileDir = createMemoryDirectory("AssetsFileDir");
  assetsFileDir.seedFile("assets", "not a directory", "text/plain");
  await assert.rejects(
    () => writeAssetFile(assetsFileDir, new Blob([PNG_BYTES], { type: "image/png" })),
    (err) => err instanceof CollectionError && err.code === "type_mismatch" && /assets/.test(err.message) && /[\u4e00-\u9fff]/.test(err.message),
  );

  // InvalidStateError / NotFoundError translated to localized CollectionError
  const invalidStateDir = createMemoryDirectory("InvalidStateDir", {
    failGetFileHandle() {
      return makeDomException("Directory removed on disk", "InvalidStateError");
    },
  });
  await assert.rejects(
    () => readCollectionFile(invalidStateDir),
    (err) => err instanceof CollectionError && err.code === "invalid_state" && /[\u4e00-\u9fff]/.test(err.message),
  );

  const emptyDir = createMemoryDirectory("EmptyDir");
  const validPath = `assets/${crypto.randomUUID()}.png`;
  await assert.rejects(
    () => readAssetFile(emptyDir, validPath),
    (err) => err instanceof CollectionError && err.code === "asset_not_found" && /[\u4e00-\u9fff]/.test(err.message),
  );
  await assert.rejects(
    () => readAssetFile(emptyDir, "../collections.json"),
    (err) => err instanceof CollectionError && err.code === "invalid_asset_path",
  );

  // Permission checks
  const promptDir = createMemoryDirectory("PromptDir", { permission: "prompt" });
  assert.equal(await directoryPermission(promptDir), "prompt");
  await assert.rejects(
    () => requireDirectoryPermission(promptDir),
    (err) => err instanceof CollectionError && err.code === "permission_required",
  );
});

test("storage.js: atomic abort on writable.write and writable.close failures", async () => {
  const initial = createCollectionData();
  const updated = applyCollectionMutation(initial, { type: "collection.create", name: "New" });

  // Fail during writable.write
  const writeFailDir = createMemoryDirectory("WriteFail", {
    failWrite(name) {
      if (name === DATA_FILE_NAME) return makeDomException("Disk full", "QuotaExceededError");
      return null;
    },
  });
  const initialText = `${JSON.stringify(initial, null, 2)}\n`;
  writeFailDir.seedFile(DATA_FILE_NAME, initialText);

  await assert.rejects(
    () => commitCollectionFile(writeFailDir, updated),
    (err) => err instanceof CollectionError && err.code === "quota_exceeded",
  );
  assert.deepEqual(writeFailDir.stats.abortedWrites, [DATA_FILE_NAME]);
  assert.equal(writeFailDir.readRawText(DATA_FILE_NAME), initialText);

  // Fail during writable.close
  const closeFailDir = createMemoryDirectory("CloseFail", {
    failClose(name) {
      if (name === DATA_FILE_NAME) return new Error("Flush failed during close");
      return null;
    },
  });
  closeFailDir.seedFile(DATA_FILE_NAME, initialText);

  await assert.rejects(
    () => commitCollectionFile(closeFailDir, updated),
    (err) => err instanceof CollectionError,
  );
  assert.deepEqual(closeFailDir.stats.abortedWrites, [DATA_FILE_NAME]);
  assert.equal(closeFailDir.readRawText(DATA_FILE_NAME), initialText);
});

test("storage.js: PNG/JPEG/GIF/WebP magic-byte validation and removeUnusedAssets", async () => {
  const dir = createMemoryDirectory("AssetsDir");

  // Valid raster formats succeed
  const pngPath = await writeAssetFile(dir, new Blob([PNG_BYTES], { type: "image/png" }));
  const jpgPath = await writeAssetFile(dir, new Blob([JPEG_BYTES], { type: "image/jpeg" }));
  const gif87Path = await writeAssetFile(dir, new Blob([GIF87A_BYTES], { type: "image/gif" }));
  const gif89Path = await writeAssetFile(dir, new Blob([GIF89A_BYTES], { type: "image/gif" }));
  const webpPath = await writeAssetFile(dir, new Blob([WEBP_BYTES], { type: "image/webp" }));

  assert.match(pngPath, /^assets\/[0-9a-f-]+\.png$/);
  assert.match(jpgPath, /^assets\/[0-9a-f-]+\.jpg$/);
  assert.match(gif87Path, /^assets\/[0-9a-f-]+\.gif$/);
  assert.match(gif89Path, /^assets\/[0-9a-f-]+\.gif$/);
  assert.match(webpPath, /^assets\/[0-9a-f-]+\.webp$/);

  const readBack = await readAssetFile(dir, pngPath);
  assert.deepEqual(new Uint8Array(await readBack.arrayBuffer()), PNG_BYTES);

  // Spoofed/non-raster formats rejected without writing files
  const assetsSubdir = await dir.getDirectoryHandle("assets");
  const countBefore = assetsSubdir.entries.size;
  for (const badBlob of [
    new Blob([HTML_BYTES], { type: "image/png" }),
    new Blob([SVG_BYTES], { type: "image/svg+xml" }),
    new Blob([ICO_BYTES], { type: "image/x-icon" }),
    new Blob([PNG_BYTES], { type: "image/jpeg" }),
  ]) {
    await assert.rejects(
      () => writeAssetFile(dir, badBlob),
      (err) => err instanceof CollectionError && err.code === "unsupported_image",
    );
  }
  assert.equal(assetsSubdir.entries.size, countBefore);

  // Seed an unmanaged user file in assets/ to confirm removeUnusedAssets never touches it
  assetsSubdir.seedFile("user-notes.txt", "keep me", "text/plain");

  let before = createCollectionData();
  before = applyCollectionMutation(before, { type: "collection.create", name: "Media" });
  const cid = before.collections[0].id;
  before = applyCollectionMutation(before, {
    type: "item.add",
    collectionId: cid,
    item: { type: "image", title: "Keep", sourceUrl: "https://example.com/1", asset: pngPath },
  });
  before = applyCollectionMutation(before, {
    type: "item.add",
    collectionId: cid,
    item: { type: "image", title: "Delete", sourceUrl: "https://example.com/2", asset: jpgPath, faviconAsset: webpPath },
  });
  const deleteId = before.collections[0].items[1].id;
  const after = applyCollectionMutation(before, { type: "item.delete", collectionId: cid, itemIds: [deleteId] });

  await removeUnusedAssets(dir, before, after);
  assert.equal(assetsSubdir.entries.has(pngPath.slice("assets/".length)), true);
  assert.equal(assetsSubdir.entries.has(jpgPath.slice("assets/".length)), false);
  assert.equal(assetsSubdir.entries.has(webpPath.slice("assets/".length)), false);
  assert.equal(assetsSubdir.entries.has("user-notes.txt"), true);

  // removeUnusedAssets when assets directory does not exist does not throw
  const noAssetsDir = createMemoryDirectory("NoAssetsDir");
  await removeUnusedAssets(noAssetsDir, before, after);
});

test("storage.js: createOperationQueue serialization, failure non-poisoning, and indexedDB onblocked", async () => {
  const enqueue = createOperationQueue();
  const order = [];

  const p1 = enqueue(async () => {
    order.push("start-1");
    await new Promise((r) => setTimeout(r, 15));
    order.push("end-1");
    return 1;
  });
  const p2 = enqueue(async () => {
    order.push("fail-2");
    throw new Error("boom");
  });
  const p3 = enqueue(async () => {
    order.push("run-3");
    return 3;
  });

  assert.equal(await p1, 1);
  await assert.rejects(() => p2, /boom/);
  assert.equal(await p3, 3);
  assert.deepEqual(order, ["start-1", "end-1", "fail-2", "run-3"]);

  // IndexedDB metadata two-key round-trip + onblocked rejection
  const prevIDB = globalThis.indexedDB;
  const mockIDB = createMemoryIndexedDB();
  globalThis.indexedDB = mockIDB;
  try {
    assert.deepEqual(await getPreferences(), DEFAULT_PREFERENCES);
    const updatedPrefs = await setPreferences({ theme: "dark", pinned: true });
    assert.deepEqual(updatedPrefs, { theme: "dark", pinned: true, lastCollectionId: null });

    const dir = createMemoryDirectory("SavedDir");
    await rememberDirectoryHandle(dir);
    assert.equal(await getDirectoryHandle(), dir);

    const store = mockIDB.databases.get(METADATA_DB_NAME).get("metadata");
    assert.deepEqual([...store.keys()].sort(), ["directoryHandle", "preferences"]);

    // Verify onblocked rejects cleanly instead of hanging
    mockIDB.setBlocked(true);
    await assert.rejects(
      () => getDirectoryHandle(),
      (err) => err instanceof CollectionError && err.code === "metadata_blocked" && /[\u4e00-\u9fff]/.test(err.message),
    );
  } finally {
    globalThis.indexedDB = prevIDB;
  }
});

// ===========================================================================
// 3. rpc.js tests
// ===========================================================================
test("rpc.js: normal resolution, error propagation, default timeouts, and timeout rejection", async () => {
  const prevChrome = globalThis.chrome;
  const prevSetTimeout = globalThis.setTimeout;
  const prevClearTimeout = globalThis.clearTimeout;
  try {
    // Normal response & default timeout observation (20s normal, 60s capture.allTabs)
    const observedDelays = [];
    let clearedCount = 0;
    globalThis.setTimeout = (fn, delay, ...args) => {
      observedDelays.push(delay);
      return prevSetTimeout(fn, delay, ...args);
    };
    globalThis.clearTimeout = (id) => {
      if (id !== undefined) clearedCount++;
      return prevClearTimeout(id);
    };

    let lastMsg = null;
    globalThis.chrome = {
      runtime: {
        async sendMessage(msg) {
          lastMsg = msg;
          return { ok: true, result: { value: 42 } };
        },
      },
    };
    const res = await rpc("state.get", { foo: "bar" });
    assert.deepEqual(res, { value: 42 });
    assert.deepEqual(lastMsg, { channel: "edge-collections", type: "state.get", foo: "bar" });
    await rpc("capture.allTabs", { name: "Tabs" });
    assert.deepEqual(observedDelays, [20_000, 60_000]);
    assert.equal(clearedCount, 2, "timers must be cleared when RPC settles");

    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;

    // Error response propagation
    globalThis.chrome = {
      runtime: {
        async sendMessage() {
          return { ok: false, error: { code: "not_found", message: "集锦已不存在。" } };
        },
      },
    };
    await assert.rejects(
      () => rpc("collection.touch", { collectionId: "x" }),
      (err) => err instanceof Error && err.code === "not_found" && err.message === "集锦已不存在。",
    );

    // Timeout rejection
    globalThis.chrome = {
      runtime: {
        sendMessage() {
          return new Promise(() => {}); // Never resolves
        },
      },
    };
    await assert.rejects(
      () => rpc("state.get", {}, { timeoutMs: 25 }),
      (err) => err instanceof Error && err.code === "timeout" && /[\u4e00-\u9fff]/.test(err.message),
    );
  } finally {
    globalThis.chrome = prevChrome;
    globalThis.setTimeout = prevSetTimeout;
    globalThis.clearTimeout = prevClearTimeout;
  }
});

// ===========================================================================
// 4. capture.js tests
// ===========================================================================
test("capture.js: readPageMetadata multi-candidate faviconUrls ordering & normalizeCapture preservation", () => {
  const prevDoc = globalThis.document;
  const prevLoc = globalThis.location;
  try {
    globalThis.location = { href: "https://shop.example.com/item/1", hostname: "shop.example.com" };
    globalThis.document = createMockDocument({
      title: "Product Page",
      metaTags: [
        { property: "og:title", content: "Widget Pro" },
        { property: "og:image", content: "/images/hero.jpg" },
      ],
      linkTags: [
        { rel: "shortcut icon", href: "/favicon.ico" },
        { rel: "icon", type: "image/x-icon", href: "/alt.ico" },
        { rel: "apple-touch-icon", href: "/apple-touch.png" },
        { rel: "icon", type: "image/png", href: "/icon-32.png" },
        { rel: "icon", type: "image/webp", href: "/icon-64.webp" },
        { rel: "icon", type: "image/png", href: "https://shop.example.com/icon-32.png" }, // duplicate
        { rel: "icon", href: "data:image/png;base64,AAAA" }, // non-http filtered out
      ],
      ldJson: [
        {
          "@type": "Product",
          offers: { price: 99.5, priceCurrency: "CNY" },
          aggregateRating: { ratingValue: 4.8, ratingCount: 120 },
        },
      ],
    });

    const meta = readPageMetadata();
    assert.equal(meta.title, "Widget Pro");
    assert.equal(meta.previewUrl, "https://shop.example.com/images/hero.jpg");
    assert.deepEqual(meta.product, { price: "99.5", currency: "CNY", rating: "4.8", ratingCount: "120" });
    assert.ok(Array.isArray(meta.faviconUrls), "faviconUrls must be an array");

    // PNG/WebP icon links come BEFORE apple-touch-icon, which comes BEFORE .ico
    const pngIdx = meta.faviconUrls.indexOf("https://shop.example.com/icon-32.png");
    const webpIdx = meta.faviconUrls.indexOf("https://shop.example.com/icon-64.webp");
    const appleIdx = meta.faviconUrls.indexOf("https://shop.example.com/apple-touch.png");
    const icoIdx = meta.faviconUrls.indexOf("https://shop.example.com/favicon.ico");

    assert.notEqual(pngIdx, -1);
    assert.notEqual(webpIdx, -1);
    assert.notEqual(appleIdx, -1);
    assert.notEqual(icoIdx, -1);
    assert.ok(pngIdx < appleIdx, "PNG icon should precede apple-touch-icon");
    assert.ok(webpIdx < appleIdx, "WebP icon should precede apple-touch-icon");
    assert.ok(appleIdx < icoIdx, "apple-touch-icon should precede .ico");
    // Deduplicated and no data: URL
    assert.equal(new Set(meta.faviconUrls).size, meta.faviconUrls.length);
    assert.equal(meta.faviconUrls.some((u) => u.startsWith("data:")), false);
    assert.equal(meta.faviconUrl, meta.faviconUrls[0]);

    // normalizeCapture preserves faviconUrls alongside faviconUrl
    const normalized = normalizeCapture(meta);
    assert.deepEqual(normalized.faviconUrls, meta.faviconUrls);
    assert.equal(normalized.faviconUrl, meta.faviconUrl);

    // Restricted URLs rejected
    assert.equal(isCollectableUrl("edge://settings"), false);
    assert.equal(isCollectableUrl("https://microsoftedge.microsoft.com/addons/detail/foo"), false);
    assert.equal(isCollectableUrl("https://example.com/ok"), true);
  } finally {
    globalThis.document = prevDoc;
    globalThis.location = prevLoc;
  }
});

test("capture.js: readDroppedContent handles missing or edge:// fallback.sourceUrl without raw TypeError", () => {
  const prevDOMParser = globalThis.DOMParser;
  globalThis.DOMParser = MockDOMParser;
  try {
    // Relative image drop with missing fallback.sourceUrl
    const relImg = makeTransfer({ "text/html": '<img src="/pic.png" alt="Logo">' });
    assert.throws(
      () => readDroppedContent(relImg, {}),
      (err) => err instanceof CollectionError && err.code === "invalid_capture" && !(err instanceof TypeError) && /[\u4e00-\u9fff]/.test(err.message),
    );

    // Relative image drop with edge:// fallback.sourceUrl
    assert.throws(
      () => readDroppedContent(relImg, { title: "New Tab", sourceUrl: "edge://newtab" }),
      (err) => err instanceof CollectionError && err.code === "invalid_capture" && !(err instanceof TypeError) && /[\u4e00-\u9fff]/.test(err.message),
    );

    // Relative link drop with edge:// fallback.sourceUrl
    const relLink = makeTransfer({ "text/html": '<a href="/docs/guide">Guide</a>' });
    assert.throws(
      () => readDroppedContent(relLink, { title: "Settings", sourceUrl: "edge://settings" }),
      (err) => err instanceof CollectionError && err.code === "invalid_capture" && !(err instanceof TypeError) && /[\u4e00-\u9fff]/.test(err.message),
    );

    // Plain quote drop with undefined fallback
    const quoteOnly = makeTransfer({ "text/plain": "Just some selected text" });
    assert.throws(
      () => readDroppedContent(quoteOnly),
      (err) => err instanceof CollectionError && err.code === "invalid_capture" && !(err instanceof TypeError),
    );

    // Valid HTTP fallback resolves relative image cleanly
    const okImg = readDroppedContent(relImg, { title: "Home", sourceUrl: "https://example.com/page" });
    assert.equal(okImg.type, "image");
    assert.equal(okImg.imageUrl, "https://example.com/pic.png");
    assert.equal(okImg.sourceUrl, "https://example.com/page");

    // Plain HTTP URL drop works even when fallback is edge://
    const absUrl = makeTransfer({ "text/plain": "https://example.org/article" });
    const okUrl = readDroppedContent(absUrl, { title: "New Tab", sourceUrl: "edge://newtab" });
    assert.equal(okUrl.type, "page");
    assert.equal(okUrl.sourceUrl, "https://example.org/article");
  } finally {
    globalThis.DOMParser = prevDOMParser;
  }
});

test("capture.js: fetchImageBlob timeout, 15 MiB size cap, 3-stage fallback (executing real page func), and non-raster rejection", async () => {
  assert.equal(DEFAULT_IMAGE_TIMEOUT_MS, 10_000);
  assert.equal(DEFAULT_IMAGE_MAX_BYTES, 15 * 1024 * 1024);

  const prevFetch = globalThis.fetch;
  const prevChrome = globalThis.chrome;
  try {
    // 1. Timeout aborts cleanly
    let sawAbort = false;
    globalThis.chrome = {};
    globalThis.fetch = (_url, init = {}) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        sawAbort = true;
        reject(makeDomException("Timed out", "TimeoutError"));
      });
    });
    await assert.rejects(
      () => fetchImageBlob("https://slow.example.com/pic.png", { timeoutMs: 25 }),
      (err) => err instanceof CollectionError && err.code === "image_timeout",
    );
    assert.equal(sawAbort, true, "fetch signal should have been aborted on timeout");

    // 2. Default 15 MiB size cap via Content-Length header
    globalThis.fetch = async () => new Response(new Uint8Array([0]), {
      status: 200,
      headers: {
        "content-type": "image/png",
        "content-length": String(15 * 1024 * 1024 + 1),
      },
    });
    await assert.rejects(
      () => fetchImageBlob("https://cdn.example.com/huge.png"),
      (err) => err instanceof CollectionError && err.code === "image_too_large",
    );

    // 2b. Size cap enforced on actual streaming body bytes even without Content-Length
    const bigPng = new Uint8Array(2048);
    bigPng.set(PNG_BYTES);
    globalThis.fetch = async () => new Response(bigPng, {
      status: 200,
      headers: { "content-type": "image/png" },
    });
    await assert.rejects(
      () => fetchImageBlob("https://cdn.example.com/oversized.png", { maxBytes: 1024 }),
      (err) => err instanceof CollectionError && err.code === "image_too_large",
    );

    // 3. Stage 1 anonymous 403 -> Stage 2 executes the real injected page function in tabId
    const stage2Log = [];
    let inPageContext = false;
    globalThis.fetch = async (_url, init = {}) => {
      stage2Log.push({ inPageContext, credentials: init.credentials, referrerPolicy: init.referrerPolicy });
      if (!inPageContext && init.credentials === "omit") {
        return new Response(HTML_BYTES, { status: 403, headers: { "content-type": "text/html" } });
      }
      if (inPageContext && init.credentials === "include") {
        return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "application/octet-stream" } });
      }
      return new Response(HTML_BYTES, { status: 403 });
    };
    globalThis.chrome = {
      scripting: {
        async executeScript({ target, func, args }) {
          stage2Log.push({ stage: "executeScript", tabId: target.tabId });
          inPageContext = true;
          try {
            const result = await func(...args);
            return [{ result }];
          } finally {
            inPageContext = false;
          }
        },
      },
    };
    const stage2Blob = await fetchImageBlob("https://hotlink.example.com/photo.png", { tabId: 77 });
    assert.equal(stage2Blob.type, "image/png");
    assert.deepEqual(new Uint8Array(await stage2Blob.arrayBuffer()), PNG_BYTES);
    assert.equal(stage2Log[0].credentials, "omit");
    assert.equal(stage2Log[0].referrerPolicy, "no-referrer");
    assert.equal(stage2Log[1].stage, "executeScript");
    assert.equal(stage2Log[1].tabId, 77);
    assert.equal(stage2Log[2].inPageContext, true);
    assert.equal(stage2Log[2].credentials, "include");

    // 4. Stage 1 returns 200 non-raster HTML -> Stage 2 fails (CORS) -> Stage 3 worker credentialed fetch succeeds
    const stage3Calls = [];
    globalThis.fetch = async (_url, init = {}) => {
      stage3Calls.push({ credentials: init.credentials });
      if (init.credentials === "omit") {
        return new Response(HTML_BYTES, { status: 200, headers: { "content-type": "text/html" } });
      }
      return new Response(JPEG_BYTES, { status: 200, headers: { "content-type": "application/octet-stream" } });
    };
    globalThis.chrome = {
      scripting: {
        async executeScript() {
          stage3Calls.push({ stage: "executeScript-failed" });
          throw new Error("CORS blocked in page");
        },
      },
    };
    const stage3Blob = await fetchImageBlob("https://auth.example.com/private.jpg", { tabId: 88 });
    assert.equal(stage3Blob.type, "image/jpeg");
    assert.deepEqual(new Uint8Array(await stage3Blob.arrayBuffer()), JPEG_BYTES);
    assert.deepEqual(stage3Calls, [
      { credentials: "omit" },
      { stage: "executeScript-failed" },
      { credentials: "include" },
    ]);

    // 5. Non-raster responses (SVG, ICO, HTML) rejected directly by fetchImageBlob with unsupported_image
    globalThis.chrome = {};
    for (const [bytes, contentType] of [
      [SVG_BYTES, "image/svg+xml"],
      [ICO_BYTES, "image/x-icon"],
      [HTML_BYTES, "text/html"],
    ]) {
      globalThis.fetch = async () => new Response(bytes, { status: 200, headers: { "content-type": contentType } });
      await assert.rejects(
        () => fetchImageBlob("https://example.com/non-raster"),
        (err) => err instanceof CollectionError && err.code === "unsupported_image",
      );
    }
  } finally {
    globalThis.fetch = prevFetch;
    globalThis.chrome = prevChrome;
  }
});

// ===========================================================================
// 5. background.js orchestration tests
// ===========================================================================
test("background.js: sync, one-shot feedback, non-blocking reads, batch tab capture, and popup URL", async (t) => {
  const prevChrome = globalThis.chrome;
  const prevIDB = globalThis.indexedDB;
  const prevFetch = globalThis.fetch;

  const mockIDB = createMemoryIndexedDB();
  const listeners = {
    onMessage: null,
    onInstalled: null,
    onStartup: null,
    onActionClicked: null,
    onContextMenuClicked: null,
  };
  const state = {
    sentMessages: [],
    menuRemoveAllCount: 0,
    createdMenus: [],
    popupHistory: [],
    badgeHistory: [],
    optionsOpened: 0,
    tabs: [],
    executeScriptImpl: async () => [],
  };

  globalThis.indexedDB = mockIDB;
  globalThis.chrome = {
    runtime: {
      id: "test-ext-id",
      getURL: (p) => `chrome-extension://test-ext-id/${p}`,
      sendMessage: async (msg) => {
        state.sentMessages.push(msg);
        return { ok: true };
      },
      openOptionsPage: () => { state.optionsOpened++; },
      onMessage: { addListener: (fn) => { listeners.onMessage = fn; } },
      onInstalled: { addListener: (fn) => { listeners.onInstalled = fn; } },
      onStartup: { addListener: (fn) => { listeners.onStartup = fn; } },
    },
    action: {
      setPopup: async (opts) => { state.popupHistory.push(opts.popup); },
      setBadgeText: async (opts) => { state.badgeHistory.push(opts.text); },
      onClicked: { addListener: (fn) => { listeners.onActionClicked = fn; } },
    },
    contextMenus: {
      removeAll: async () => {
        state.menuRemoveAllCount++;
        state.createdMenus = [];
      },
      create: (opts) => { state.createdMenus.push(opts); },
      onClicked: { addListener: (fn) => { listeners.onContextMenuClicked = fn; } },
    },
    sidePanel: {
      open: async () => {},
    },
    tabs: {
      query: async () => state.tabs,
      create: async () => ({}),
    },
    windows: {
      create: async () => ({}),
    },
    commands: {
      getAll: async () => [{ name: "_execute_action", shortcut: "Ctrl+Shift+Y" }],
    },
    scripting: {
      executeScript: (args) => state.executeScriptImpl(args),
    },
  };

  // Import background.js AFTER globals are configured
  const { handleRuntimeMessage } = await import("../background.js");

  const callRpc = (type, payload = {}) => handleRuntimeMessage({
    channel: "edge-collections",
    type,
    ...payload,
  });

  t.after(() => {
    globalThis.chrome = prevChrome;
    globalThis.indexedDB = prevIDB;
    globalThis.fetch = prevFetch;
  });

  await t.test("directory.initialize on existing collections.json still rebuilds menus and broadcasts state.changed", async () => {
    const dir = createMemoryDirectory("ExistingDir");
    let existing = createCollectionData();
    existing = applyCollectionMutation(existing, { type: "collection.create", name: "ExistingOne" });
    dir.seedFile(DATA_FILE_NAME, `${JSON.stringify(existing, null, 2)}\n`);
    await rememberDirectoryHandle(dir);

    state.sentMessages.length = 0;
    const beforeRemoveAll = state.menuRemoveAllCount;

    const result = await callRpc("directory.initialize");
    assert.equal(result.directory.status, "ready");
    assert.equal(result.data.collections.length, 1);
    assert.equal(result.data.collections[0].name, "ExistingOne");
    assert.ok(state.menuRemoveAllCount > beforeRemoveAll, "rebuildMenus should have run");
    assert.ok(state.createdMenus.some((m) => m.title === "ExistingOne"), "context menu should list ExistingOne");
    assert.ok(
      state.sentMessages.some((m) => m.type === "state.changed"),
      "directory.initialize on existing data must broadcast state.changed",
    );
  });

  await t.test("directory.sync broadcasts state.changed and rebuilds menus", async () => {
    const dir = createMemoryDirectory("ReconnectedDir");
    let data = createCollectionData();
    data = applyCollectionMutation(data, { type: "collection.create", name: "SyncedCollection" });
    dir.seedFile(DATA_FILE_NAME, `${JSON.stringify(data, null, 2)}\n`);
    await rememberDirectoryHandle(dir);

    state.sentMessages.length = 0;
    const beforeRemoveAll = state.menuRemoveAllCount;

    const result = await callRpc("directory.sync");
    assert.equal(result.directory.status, "ready");
    assert.equal(result.data.collections[0].name, "SyncedCollection");
    assert.ok(state.menuRemoveAllCount > beforeRemoveAll, "directory.sync should rebuild menus");
    assert.ok(state.createdMenus.some((m) => m.title === "SyncedCollection"));
    assert.ok(
      state.sentMessages.some((m) => m.type === "state.changed"),
      "directory.sync must broadcast state.changed",
    );
  });

  await t.test("feedback is returned once on state.get and not replayed on subsequent mutations", async () => {
    const dir = createMemoryDirectory("FeedbackDir");
    let data = createCollectionData();
    data = applyCollectionMutation(data, { type: "collection.create", name: "Inbox" });
    const cid = data.collections[0].id;
    dir.seedFile(DATA_FILE_NAME, `${JSON.stringify(data, null, 2)}\n`);
    await rememberDirectoryHandle(dir);

    // Trigger real context menu click to set background feedback
    await listeners.onContextMenuClicked(
      {
        menuItemId: `collection:${cid}`,
        selectionText: "Important quote",
        pageUrl: "https://example.com/quote",
      },
      { id: 10, title: "Example", url: "https://example.com/quote" },
    );

    // First state.get returns the feedback
    const firstState = await callRpc("state.get");
    assert.ok(firstState.feedback, "first state.get should deliver feedback");
    assert.equal(firstState.feedback.error, false);

    // Subsequent mutation does NOT replay stale feedback
    const mutated = await callRpc("collection.create", { name: "Second" });
    assert.equal(mutated.feedback, null);

    // Second state.get sees feedback already cleared
    const secondState = await callRpc("state.get");
    assert.equal(secondState.feedback, null);
  });

  await t.test("read-only state.get and asset.get resolve immediately while slow capture fetch is pending", async () => {
    const dir = createMemoryDirectory("ConcurrencyDir");
    const assetPath = await writeAssetFile(dir, new Blob([PNG_BYTES], { type: "image/png" }));
    let data = createCollectionData();
    data = applyCollectionMutation(data, { type: "collection.create", name: "FastReads" });
    const cid = data.collections[0].id;
    data = applyCollectionMutation(data, {
      type: "item.add",
      collectionId: cid,
      item: { type: "image", title: "Existing", sourceUrl: "https://example.com/e", asset: assetPath },
    });
    dir.seedFile(DATA_FILE_NAME, `${JSON.stringify(data, null, 2)}\n`);
    await rememberDirectoryHandle(dir);

    let releaseFetch;
    let fetchStartedResolve;
    const fetchStarted = new Promise((r) => { fetchStartedResolve = r; });
    globalThis.fetch = () => {
      fetchStartedResolve();
      return new Promise((resolve) => {
        releaseFetch = () => resolve(new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } }));
      });
    };

    // Kick off a slow image drop capture
    const slowCapture = callRpc("capture.drop", {
      collectionId: cid,
      capture: {
        type: "image",
        title: "Slow Image",
        sourceUrl: "https://example.com/slow",
        imageUrl: "https://slow.example.com/img.png",
      },
    });

    await fetchStarted;

    // While slowCapture's network fetch is still unresolved, state.get and asset.get MUST resolve immediately!
    let captureFinished = false;
    slowCapture.finally(() => { captureFinished = true; });

    const [readState, readAsset, readCmds] = await Promise.all([
      callRpc("state.get"),
      callRpc("asset.get", { path: assetPath }),
      callRpc("commands.get"),
    ]);

    assert.equal(captureFinished, false, "read RPCs must finish while slow fetch is still pending");
    assert.equal(readState.directory.status, "ready");
    assert.equal(readAsset.mime, "image/png");
    assert.equal(readCmds.length, 1);

    // Release slow fetch and verify capture completes cleanly
    releaseFetch();
    const captureResult = await slowCapture;
    assert.equal(captureResult.data.collections[0].items.length, 2);
  });

  await t.test("capture.allTabs uses bounded concurrency, preserves original tab.index order, and reports saved/skipped counts", async () => {
    const dir = createMemoryDirectory("AllTabsDir");
    const data = createCollectionData();
    dir.seedFile(DATA_FILE_NAME, `${JSON.stringify(data, null, 2)}\n`);
    await rememberDirectoryHandle(dir);

    // 7 tabs intentionally unsorted: 5 valid, 1 restricted edge://, 1 script failure
    state.tabs = [
      { id: 6, index: 5, url: "https://example.com/tab-5", title: "Tab 5" },
      { id: 2, index: 1, url: "edge://settings", title: "Settings" },
      { id: 1, index: 0, url: "https://example.com/tab-0", title: "Tab 0" },
      { id: 3, index: 2, url: "https://fail.example.com/tab-2", title: "Broken" },
      { id: 7, index: 6, url: "https://example.com/tab-6", title: "Tab 6" },
      { id: 4, index: 3, url: "https://example.com/tab-3", title: "Tab 3" },
      { id: 5, index: 4, url: "https://example.com/tab-4", title: "Tab 4" },
    ];

    let active = 0;
    let maxActive = 0;
    state.executeScriptImpl = async ({ target }) => {
      active++;
      if (active > maxActive) maxActive = active;
      try {
        if (target.tabId === 3) throw new Error("Script blocked");
        const delay = target.tabId === 1 ? 45 : 15;
        await new Promise((r) => setTimeout(r, delay));
        const tab = state.tabs.find((tb) => tb.id === target.tabId);
        return [{
          result: {
            type: "page",
            title: tab.title,
            sourceUrl: tab.url,
            previewUrl: null,
            faviconUrl: null,
            faviconUrls: [],
          },
        }];
      } finally {
        active--;
      }
    };
    globalThis.fetch = async () => new Response(HTML_BYTES, { status: 404 });

    const res = await callRpc("capture.allTabs", { name: "Window Tabs" });
    const created = res.data.collections.find((c) => c.id === res.collectionId);
    assert.ok(created);
    assert.deepEqual(
      created.items.map((item) => item.title),
      ["Tab 0", "Tab 3", "Tab 4", "Tab 5", "Tab 6"],
      "saved items must preserve original tab.index order",
    );
    assert.ok(maxActive > 1 && maxActive <= 4, `expected bounded concurrency in (1..4], got ${maxActive}`);
    assert.match(res.message, /5/);
    assert.match(res.message, /2/);
  });

  await t.test("capture.current tries multi-candidate faviconUrls sequentially and passes tabId for hotlink fallback", async () => {
    const dir = createMemoryDirectory("FaviconDir");
    let data = createCollectionData();
    data = applyCollectionMutation(data, { type: "collection.create", name: "Sites" });
    const cid = data.collections[0].id;
    dir.seedFile(DATA_FILE_NAME, `${JSON.stringify(data, null, 2)}\n`);
    await rememberDirectoryHandle(dir);

    state.tabs = [{ id: 50, index: 0, active: true, url: "https://site.example.com", title: "Site" }];
    let sawHotlinkTabId = null;
    state.executeScriptImpl = async ({ target, func, args }) => {
      if (func === readPageMetadata) {
        return [{
          result: {
            type: "page",
            title: "Site",
            sourceUrl: "https://site.example.com/",
            previewUrl: "https://site.example.com/hotlink-preview.png",
            faviconUrl: "https://site.example.com/broken.png",
            faviconUrls: [
              "https://site.example.com/broken.png",
              "https://site.example.com/apple-touch.png",
              "https://site.example.com/favicon.ico",
            ],
          },
        }];
      }
      if (args?.[0]?.endsWith("hotlink-preview.png")) {
        sawHotlinkTabId = target.tabId;
        return [{ result: { ok: true, base64: Buffer.from(PNG_BYTES).toString("base64"), mime: "image/png" } }];
      }
      return [{ result: { ok: false, code: "image_fetch_failed" } }];
    };

    const fetched = [];
    globalThis.fetch = async (url) => {
      fetched.push(url);
      if (url.endsWith("hotlink-preview.png")) return new Response(HTML_BYTES, { status: 403 });
      if (url.endsWith("broken.png")) return new Response(HTML_BYTES, { status: 404 });
      if (url.endsWith("apple-touch.png")) {
        return new Response(PNG_BYTES, { status: 200, headers: { "content-type": "image/png" } });
      }
      return new Response(ICO_BYTES, { status: 200, headers: { "content-type": "image/x-icon" } });
    };

    const res = await callRpc("capture.current", { collectionId: cid });
    const saved = res.data.collections[0].items[0];
    assert.equal(sawHotlinkTabId, 50, "capture.current must pass active tabId to hotlink fallback");
    assert.match(saved.previewAsset, /^assets\/[0-9a-f-]+\.png$/);
    assert.match(saved.faviconAsset, /^assets\/[0-9a-f-]+\.png$/);
    assert.equal(fetched.includes("https://site.example.com/favicon.ico"), false, "should stop once a valid favicon succeeds");
  });

  await t.test("capture.commitPending clears pendingCapture before state.changed and preserves it on commit failure", async () => {
    const dir = createMemoryDirectory("PendingDir");
    let data = createCollectionData();
    data = applyCollectionMutation(data, { type: "collection.create", name: "Target" });
    const cid = data.collections[0].id;
    dir.seedFile(DATA_FILE_NAME, `${JSON.stringify(data, null, 2)}\n`);
    await rememberDirectoryHandle(dir);

    await callRpc("capture.prepare", {
      info: { selectionText: "Captured quote", pageUrl: "https://example.com/p" },
      tab: { id: 12, title: "Page", url: "https://example.com/p" },
    });

    // Simulate commit failure: pendingCapture must be preserved
    const failDir = createMemoryDirectory("PendingFailDir", {
      failWrite(name) {
        if (name === DATA_FILE_NAME) return new Error("Disk write error");
        return null;
      },
    });
    failDir.seedFile(DATA_FILE_NAME, `${JSON.stringify(data, null, 2)}\n`);
    await rememberDirectoryHandle(failDir);
    await assert.rejects(() => callRpc("capture.commitPending", { collectionId: cid }));
    const afterFail = await callRpc("state.get");
    assert.ok(afterFail.pendingCapture, "pendingCapture should remain available if commit fails");

    // Now switch back to writable directory and verify state.get triggered on state.changed sees pendingCapture: null
    await rememberDirectoryHandle(dir);
    let pendingDuringBroadcast = "unset";
    let broadcastCheck = null;
    const origSend = globalThis.chrome.runtime.sendMessage;
    globalThis.chrome.runtime.sendMessage = async (msg) => {
      state.sentMessages.push(msg);
      if (msg?.type === "state.changed" && !broadcastCheck) {
        broadcastCheck = callRpc("state.get").then((snapshot) => {
          pendingDuringBroadcast = snapshot.pendingCapture;
        });
      }
      return { ok: true };
    };
    try {
      const committed = await callRpc("capture.commitPending", { collectionId: cid });
      assert.equal(committed.pendingCapture, null);
      assert.ok(broadcastCheck, "capture.commitPending must broadcast state.changed");
      await broadcastCheck;
      assert.equal(pendingDuringBroadcast, null, "pendingCapture must be cleared before state.changed broadcasts");
    } finally {
      globalThis.chrome.runtime.sendMessage = origSend;
    }
  });

  await t.test("preferences.set and restoreEntrypoints set popup to collection.html?popup=1 when unpinned", async () => {
    state.popupHistory.length = 0;
    await callRpc("preferences.set", { patch: { pinned: true } });
    await callRpc("preferences.set", { patch: { pinned: false } });
    assert.deepEqual(state.popupHistory, ["", "collection.html?popup=1"]);

    state.popupHistory.length = 0;
    await listeners.onInstalled();
    assert.deepEqual(state.popupHistory, ["collection.html?popup=1"]);
  });
});

// ===========================================================================
// 6. Static contract checks on manifest.json, collection.html, setup.html, ui.css
// ===========================================================================
test("static contracts: manifest.json, collection.html, setup.html, and ui.css branding & stable selectors", async () => {
  const [manifestRaw, collectionHtml, setupHtml, uiCss] = await Promise.all([
    fs.readFile(path.join(EXTENSION_DIR, "manifest.json"), "utf8"),
    fs.readFile(path.join(EXTENSION_DIR, "collection.html"), "utf8"),
    fs.readFile(path.join(EXTENSION_DIR, "setup.html"), "utf8"),
    fs.readFile(path.join(EXTENSION_DIR, "ui.css"), "utf8"),
  ]);

  const manifest = JSON.parse(manifestRaw);
  assert.equal(manifest.name, "集锦");
  assert.equal(manifest.action.default_title, "集锦");
  assert.equal(manifest.action.default_popup, "collection.html?popup=1");
  assert.equal(manifest.commands._execute_action.description, "打开集锦");
  assert.equal(manifest.side_panel.default_path, "collection.html?panel=1");
  assert.equal(manifest.options_ui.page, "setup.html");
  assert.equal(manifest.content_security_policy.extension_pages, "script-src 'self'; object-src 'none'");

  // collection.html branding, confirm-dialog, annotation delete button, SVG icons, and documented stable selectors
  assert.match(collectionHtml, /<title>\s*集锦\s*<\/title>/);
  assert.doesNotMatch(collectionHtml, /经典集锦/);
  assert.match(collectionHtml, /<dialog\b[^>]*id="confirm-dialog"/);
  assert.match(collectionHtml, /<svg\b/);
  assert.doesNotMatch(collectionHtml, /[⌖]/);
  assert.doesNotMatch(collectionHtml, /▤＋/);

  for (const id of [
    "new-collection",
    "add-current",
    "add-note",
    "more",
    "back",
    "pin",
    "close",
    "copy-selected",
    "delete-selected",
    "name-dialog",
    "name-input",
    "name-form",
    "note-dialog",
    "note-title",
    "note-editor",
    "note-save",
    "note-delete-annotation",
    "note-heading-level",
    "note-colors",
    "menu",
    "directory-required",
    "setup",
    "directory-secondary",
    "confirm-dialog",
    "confirm-form",
    "confirm-cancel",
    "confirm-ok",
  ]) {
    assert.match(collectionHtml, new RegExp(`id="${id}"`), `collection.html missing #${id}`);
  }
  assert.match(collectionHtml, /data-command="/, "collection.html missing [data-command]");

  // setup.html branding and documented stable selectors
  assert.match(setupHtml, /<title>[^<]*集锦[^<]*<\/title>/);
  assert.doesNotMatch(setupHtml, /经典集锦/);
  for (const id of ["choose", "reconnect", "initialize", "refresh", "status", "directory-name"]) {
    assert.match(setupHtml, new RegExp(`id="${id}"`), `setup.html missing #${id}`);
  }

  // ui.css key surface modes, selection highlight, and DnD indicators
  assert.match(uiCss, /\.collection\.panel\b/);
  assert.match(uiCss, /\.collection\.popup\b/);
  assert.match(uiCss, /\.collection\.tab-view\b/);
  assert.match(uiCss, /:has\(\.row-check:checked\)/);
  assert.match(uiCss, /\.drop-before\b/);
  assert.match(uiCss, /\.drop-target\b/);
});
