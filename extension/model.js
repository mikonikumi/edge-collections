export const DATA_FORMAT = "edge-classic-collections";
export const DATA_VERSION = 1;
export const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const ASSET_PATH = /^assets\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|gif|webp)$/;
export const SORT_MODES = ["manual", "name", "created", "used"];

export class CollectionError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "CollectionError";
    this.code = code;
  }
}

function invalid(message) {
  throw new CollectionError("invalid_data", message);
}

function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function requiredText(value, label) {
  if (typeof value !== "string" || !value.trim()) invalid(`${label}不能为空。`);
  return value.trim();
}

export function sourceUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    invalid("来源链接无效。");
  }
  if (!["http:", "https:"].includes(url.protocol)) invalid("仅支持普通网页的来源链接。");
  return url.href;
}

function validateItem(item) {
  if (!record(item)) invalid("条目格式无效。");
  requiredText(item.title, "条目标题");
  if (!["page", "image", "quote", "note"].includes(item.type)) invalid("条目类型不受支持。");
  if (item.type !== "note") sourceUrl(item.sourceUrl);
  if (["quote", "note"].includes(item.type) && typeof item.text !== "string") invalid("条目文字无效。");
  if (item.type === "image" && !ASSET_PATH.test(item.asset ?? "")) invalid("图片文件路径无效。");
  for (const key of ["previewAsset", "faviconAsset"]) {
    if (item[key] !== undefined && !ASSET_PATH.test(item[key])) invalid("预览文件路径无效。");
  }
  if (item.annotation !== undefined && typeof item.annotation !== "string") validateNote(item.annotation);
  if (item.html !== undefined && typeof item.html !== "string") invalid("笔记格式无效。");
  if (item.background !== undefined && !/^#[0-9a-f]{6}$/i.test(item.background)) invalid("笔记颜色无效。");
  if (item.lastUsedAt !== undefined && !timestamp(item.lastUsedAt)) invalid("条目使用时间无效。");
  if (item.product !== undefined) {
    if (!record(item.product)) invalid("商品信息无效。");
    for (const key of ["price", "currency", "rating", "ratingCount"]) {
      if (item.product[key] !== undefined && typeof item.product[key] !== "string") invalid("商品信息无效。");
    }
  }
}

function validateNote(note) {
  if (!record(note) || typeof note.text !== "string" || typeof note.html !== "string"
    || !/^#[0-9a-f]{6}$/i.test(note.background)) invalid("笔记格式或颜色无效。");
}

// External JSON is validated here; every view and mutation uses this contract.
export function assertCollectionData(data) {
  if (!record(data) || data.format !== DATA_FORMAT) {
    throw new CollectionError("unknown_format", "已有 collections.json 不属于本扩展，未覆盖该文件。");
  }
  if (data.version !== DATA_VERSION) {
    throw new CollectionError("unsupported_version", "数据文件版本不受支持，未覆盖该文件。");
  }
  if (!timestamp(data.createdAt) || !timestamp(data.updatedAt) || !Array.isArray(data.collections)) {
    invalid("集锦文件结构无效，未覆盖该文件。");
  }
  const ids = new Set();
  function identity(value) {
    const id = requiredText(value.id, "标识");
    if (!ID_PATTERN.test(id)) invalid("数据标识格式无效。");
    if (ids.has(id)) invalid("数据文件中存在重复标识。");
    ids.add(id);
    if (!timestamp(value.createdAt) || !timestamp(value.updatedAt)) invalid("时间字段无效。");
  }
  for (const collection of data.collections) {
    if (!record(collection) || !Array.isArray(collection.items)) invalid("集锦结构无效。");
    identity(collection);
    requiredText(collection.name, "集锦名称");
    if (!timestamp(collection.lastUsedAt) || !SORT_MODES.includes(collection.sort)) invalid("集锦排序字段无效。");
    for (const item of collection.items) {
      validateItem(item);
      identity(item);
    }
  }
  if (data.collectionSort !== undefined && !SORT_MODES.includes(data.collectionSort)) invalid("集锦排序方式无效。");
  return data;
}

export function parseCollectionData(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (cause) {
    throw new CollectionError("invalid_json", "collections.json 无法读取，未覆盖该文件。", { cause });
  }
  return assertCollectionData(data);
}

export function createCollectionData() {
  const now = new Date().toISOString();
  return { format: DATA_FORMAT, version: DATA_VERSION, createdAt: now, updatedAt: now, collections: [] };
}

function ordered(values, mode, nameKey) {
  if (!mode || mode === "manual") return [...values];
  return [...values].sort((a, b) => mode === "name"
    ? a[nameKey].localeCompare(b[nameKey], "zh-CN")
    : Date.parse(b[mode === "created" ? "createdAt" : "lastUsedAt"] ?? b.createdAt)
      - Date.parse(a[mode === "created" ? "createdAt" : "lastUsedAt"] ?? a.createdAt));
}

export function orderedCollections(data) { return ordered(data.collections, data.collectionSort, "name"); }
export function orderedItems(collection) { return ordered(collection.items, collection.sort, "title"); }

function selected(values, ids) {
  if (ids === undefined) return values;
  if (!Array.isArray(ids) || !ids.length || new Set(ids).size !== ids.length) invalid("请选择操作范围。");
  if (ids.some((id) => !values.some((value) => value.id === id))) {
    throw new CollectionError("not_found", "所选内容已不存在，请刷新后重试。");
  }
  return values.filter((value) => ids.includes(value.id));
}

// Opening, copying and deleting share the same explicit scope and displayed order.
export function selectContent(data, scope = {}) {
  if (scope.collectionId) {
    const collection = data.collections.find((entry) => entry.id === scope.collectionId);
    if (!collection) throw new CollectionError("not_found", "集锦已不存在。");
    return [{ collection, items: selected(orderedItems(collection), scope.itemIds) }];
  }
  return selected(orderedCollections(data), scope.collectionIds).map((collection) => ({ collection, items: orderedItems(collection) }));
}

export function referencedAssets(data) {
  return new Set(data.collections.flatMap((collection) => collection.items.flatMap((item) =>
    [item.asset, item.previewAsset, item.faviconAsset].filter(Boolean))));
}

function move(values, id, beforeId) {
  const index = values.findIndex((value) => value.id === id);
  if (index < 0) throw new CollectionError("not_found", "拖动的内容已不存在。");
  if (id === beforeId) return;
  const [value] = values.splice(index, 1);
  const target = beforeId == null ? values.length : values.findIndex((entry) => entry.id === beforeId);
  if (target < 0) throw new CollectionError("not_found", "目标位置已不存在。");
  values.splice(target, 0, value);
}

// Array order persists independently from sort projections, so cancel restores manual order.
export function applyCollectionMutation(data, mutation) {
  if (!record(mutation)) invalid("操作格式无效。");
  const next = structuredClone(data);
  const now = new Date().toISOString();
  if (mutation.type === "collection.create") {
    next.collections.push({
      id: crypto.randomUUID(), name: requiredText(mutation.name, "集锦名称"),
      createdAt: now, updatedAt: now, lastUsedAt: now, sort: "manual", items: [],
    });
  } else if (mutation.type === "collection.delete") {
    if (!Array.isArray(mutation.collectionIds)) invalid("请选择要删除的集锦。");
    const ids = selectContent(next, { collectionIds: mutation.collectionIds }).map(({ collection }) => collection.id);
    next.collections = next.collections.filter((entry) => !ids.includes(entry.id));
  } else if (mutation.type === "collections.sort") {
    if (!SORT_MODES.includes(mutation.mode)) invalid("排序方式无效。");
    next.collectionSort = mutation.mode;
  } else if (mutation.type === "collection.move") {
    next.collections = orderedCollections(next);
    move(next.collections, mutation.collectionId, mutation.beforeId);
    next.collectionSort = "manual";
  } else {
    const collection = next.collections.find((entry) => entry.id === mutation.collectionId);
    if (!collection) throw new CollectionError("not_found", "集锦已不存在，请刷新后重试。");
    switch (mutation.type) {
      case "collection.rename":
        collection.name = requiredText(mutation.name, "集锦名称");
        break;
      case "collection.touch":
        break;
      case "items.sort":
        if (!SORT_MODES.includes(mutation.mode)) invalid("排序方式无效。");
        collection.sort = mutation.mode;
        break;
      case "item.delete": {
        if (!Array.isArray(mutation.itemIds)) invalid("请选择要删除的条目。");
        const ids = selected(collection.items, mutation.itemIds).map((item) => item.id);
        collection.items = collection.items.filter((item) => !ids.includes(item.id));
        break;
      }
      case "item.move": {
        const destination = next.collections.find((entry) => entry.id === (mutation.destinationCollectionId ?? collection.id));
        if (!destination) throw new CollectionError("not_found", "目标集锦已不存在。");
        collection.items = orderedItems(collection);
        if (destination.id !== collection.id) destination.items = orderedItems(destination);
        if (destination.id === collection.id) move(collection.items, mutation.itemId, mutation.beforeId);
        else {
          const index = collection.items.findIndex((item) => item.id === mutation.itemId);
          if (index < 0) throw new CollectionError("not_found", "条目已不存在。");
          const target = mutation.beforeId == null ? destination.items.length : destination.items.findIndex((item) => item.id === mutation.beforeId);
          if (target < 0) throw new CollectionError("not_found", "目标位置已不存在。");
          destination.items.splice(target, 0, collection.items.splice(index, 1)[0]);
          destination.updatedAt = now;
        }
        destination.sort = "manual";
        collection.sort = "manual";
        break;
      }
      case "item.update":
      case "item.touch": {
        const item = collection.items.find((entry) => entry.id === mutation.itemId);
        if (!item) throw new CollectionError("not_found", "条目已不存在。");
        if (mutation.type === "item.update") {
          const patch = mutation.patch;
          if (!record(patch)) invalid("编辑内容无效。");
          for (const [key, value] of Object.entries(patch)) {
            if (key === "title") item.title = requiredText(value, "条目标题");
            else if (key === "annotation") {
              if (value === null) delete item.annotation;
              else { validateNote(value); item.annotation = value; }
            }
            else if (["text", "html", "background"].includes(key) && item.type === "note") item[key] = value;
            else invalid("此条目字段不能编辑。");
          }
          validateItem(item);
          item.updatedAt = now;
        }
        item.lastUsedAt = now;
        break;
      }
      case "item.add": {
        const input = mutation.item;
        if (!record(input)) invalid("条目格式无效。");
        const item = {
          id: crypto.randomUUID(), type: input.type, title: requiredText(input.title, "条目标题"),
          createdAt: now, updatedAt: now, lastUsedAt: now,
        };
        if (item.type !== "note") item.sourceUrl = sourceUrl(input.sourceUrl);
        if (["quote", "note"].includes(item.type)) item.text = input.text;
        for (const key of ["asset", "previewAsset", "faviconAsset", "annotation", "html", "background", "product", "previewUnavailable"]) {
          if (input[key] !== undefined) item[key] = input[key];
        }
        validateItem(item);
        if (mutation.beforeId == null) collection.items.push(item);
        else {
          collection.items = orderedItems(collection);
          const index = collection.items.findIndex((entry) => entry.id === mutation.beforeId);
          if (index < 0) throw new CollectionError("not_found", "目标位置已不存在。");
          collection.items.splice(index, 0, item);
          collection.sort = "manual";
        }
        break;
      }
      default:
        throw new CollectionError("unknown_operation", "暂不支持此操作。");
    }
    collection.updatedAt = now;
    collection.lastUsedAt = now;
  }
  next.updatedAt = now;
  return next;
}
