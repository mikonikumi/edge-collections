import { ASSET_PATH, ID_PATTERN, CollectionError, assertCollectionData, parseCollectionData, referencedAssets } from "./model.js";

export const METADATA_DB_NAME = "edge-collections-metadata";
export const DATA_FILE_NAME = "collections.json";
export const DEFAULT_PREFERENCES = { theme: "system", pinned: false, lastCollectionId: null };

// This database has exactly two keys: directoryHandle and preferences. No content or queue.
async function metadata(mode, key, value) {
  if (typeof indexedDB === "undefined") throw new CollectionError("metadata_unavailable", "浏览器无法记住数据文件夹。");
  const db = await new Promise((resolve, reject) => {
    const request = indexedDB.open(METADATA_DB_NAME, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames?.contains?.("metadata")) {
        request.result.createObjectStore("metadata");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new CollectionError("metadata_error", "无法读取扩展本地元数据。"));
    request.onblocked = () => reject(new CollectionError("metadata_blocked", "扩展元数据存储被其他页面占用，请关闭其他扩展页面后重试。"));
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("metadata", mode);
      const store = transaction.objectStore("metadata");
      const request = mode === "readonly" ? store.get(key) : store.put(value, key);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error ?? request.error ?? new CollectionError("metadata_aborted", "元数据保存已中止，请重试。"));
      transaction.onerror = () => reject(transaction.error ?? request.error ?? new CollectionError("metadata_error", "元数据读写失败，请重试。"));
    });
  } finally {
    db.close();
  }
}

function translateFilesystemError(error, context = {}) {
  if (error instanceof CollectionError) return error;
  const name = error?.name;
  if (name === "AbortError") return error;
  const entry = context.entry;
  if (name === "TypeMismatchError") {
    if (entry === DATA_FILE_NAME) {
      return new CollectionError("type_mismatch", `所选文件夹中存在名为 ${DATA_FILE_NAME} 的子文件夹，无法作为集锦文件读取或覆盖。`, { cause: error });
    }
    if (entry === "assets") {
      return new CollectionError("type_mismatch", "所选文件夹中存在名为 assets 的普通文件，无法作为图片目录使用。", { cause: error });
    }
    return new CollectionError("type_mismatch", "所选文件夹中的文件或子目录类型冲突，未覆盖任何内容。", { cause: error });
  }
  if (name === "NotFoundError") {
    if (context.kind === "asset") {
      return new CollectionError("asset_not_found", "找不到对应的本地图片文件，它可能已被移动或删除。", { cause: error });
    }
    return new CollectionError("directory_not_found", "所选数据文件夹或文件已不存在，请检查磁盘位置或重新选择文件夹。", { cause: error });
  }
  if (name === "InvalidStateError") {
    return new CollectionError("invalid_state", "数据文件夹或文件状态已失效，请重新连接文件夹后再试。", { cause: error });
  }
  if (name === "NotAllowedError" || name === "SecurityError") {
    return new CollectionError("permission_required", "没有数据文件夹的读写权限，请重新授权。", { cause: error });
  }
  if (name === "QuotaExceededError") {
    return new CollectionError("quota_exceeded", "目标磁盘空间不足，无法写入文件。", { cause: error });
  }
  return new CollectionError("filesystem_error", "无法访问所选数据文件夹，请检查磁盘状态或浏览器权限。", { cause: error });
}

export function getDirectoryHandle() {
  return metadata("readonly", "directoryHandle");
}

export function rememberDirectoryHandle(handle) {
  if (handle?.kind !== "directory") throw new CollectionError("invalid_directory", "请选择数据文件夹。");
  return metadata("readwrite", "directoryHandle", handle);
}

export async function getPreferences() {
  return { ...DEFAULT_PREFERENCES, ...await metadata("readonly", "preferences") };
}

export async function setPreferences(patch) {
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    throw new CollectionError("invalid_preferences", "设置格式无效。");
  }
  const next = await getPreferences();
  for (const [key, value] of Object.entries(patch)) {
    if (key === "theme" && ["system", "light", "dark"].includes(value)) next.theme = value;
    else if (key === "pinned" && typeof value === "boolean") next.pinned = value;
    else if (key === "lastCollectionId" && (value === null || (typeof value === "string" && ID_PATTERN.test(value)))) next.lastCollectionId = value;
    else throw new CollectionError("invalid_preferences", "此设置不受支持。");
  }
  await metadata("readwrite", "preferences", next);
  return next;
}

export async function directoryPermission(handle) {
  if (!handle) return "unselected";
  if (typeof handle.queryPermission !== "function") {
    throw new CollectionError("filesystem_unsupported", "当前浏览器不能在此页面访问所选数据文件夹。");
  }
  try {
    return await handle.queryPermission({ mode: "readwrite" });
  } catch (error) {
    throw translateFilesystemError(error);
  }
}

export async function requireDirectoryPermission(handle) {
  if (!handle) throw new CollectionError("directory_required", "请先选择非 C 盘的数据文件夹。");
  if (await directoryPermission(handle) !== "granted") {
    throw new CollectionError("permission_required", "需要重新授权数据文件夹，请打开设置。");
  }
}

async function existingFile(directory, name) {
  try {
    return await directory.getFileHandle(name);
  } catch (error) {
    if (error?.name === "NotFoundError") return null;
    throw translateFilesystemError(error, { entry: name });
  }
}

export async function readCollectionFile(directory) {
  await requireDirectoryPermission(directory);
  const fileHandle = await existingFile(directory, DATA_FILE_NAME);
  if (!fileHandle) return null;
  let text;
  try {
    text = await (await fileHandle.getFile()).text();
  } catch (error) {
    throw translateFilesystemError(error, { entry: DATA_FILE_NAME });
  }
  return parseCollectionData(text);
}

async function commitFile(fileHandle, value, context = {}) {
  let writable;
  try {
    writable = await fileHandle.createWritable();
  } catch (error) {
    throw translateFilesystemError(error, context);
  }
  try {
    await writable.write(value);
    await writable.close();
  } catch (error) {
    // Abort only this uncommitted stream; the original error remains visible.
    try { await writable.abort(); } catch { /* The stream may already be closed. */ }
    throw translateFilesystemError(error, context);
  }
}

export async function commitCollectionFile(directory, data) {
  await requireDirectoryPermission(directory);
  assertCollectionData(data);
  let fileHandle = await existingFile(directory, DATA_FILE_NAME);
  // Check ownership immediately before opening a writable stream, including initialization.
  if (fileHandle) {
    let text;
    try {
      text = await (await fileHandle.getFile()).text();
    } catch (error) {
      throw translateFilesystemError(error, { entry: DATA_FILE_NAME });
    }
    parseCollectionData(text);
  } else {
    try {
      fileHandle = await directory.getFileHandle(DATA_FILE_NAME, { create: true });
    } catch (error) {
      throw translateFilesystemError(error, { entry: DATA_FILE_NAME });
    }
  }
  await commitFile(fileHandle, `${JSON.stringify(data, null, 2)}\n`, { entry: DATA_FILE_NAME });
}

function imageExtension(bytes, mime) {
  const start = (...signature) => signature.every((byte, index) => bytes[index] === byte);
  const ascii = (offset, text) => [...text].every((char, index) => bytes[offset + index] === char.charCodeAt(0));
  if (mime === "image/png" && start(137, 80, 78, 71, 13, 10, 26, 10)) return "png";
  if (mime === "image/jpeg" && start(255, 216, 255)) return "jpg";
  if (mime === "image/gif" && (ascii(0, "GIF87a") || ascii(0, "GIF89a"))) return "gif";
  if (mime === "image/webp" && ascii(0, "RIFF") && ascii(8, "WEBP")) return "webp";
  throw new CollectionError("unsupported_image", "图片格式无效或暂不支持，请使用 PNG、JPEG、GIF 或 WebP。");
}

export async function writeAssetFile(directory, blob) {
  await requireDirectoryPermission(directory);
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const extension = imageExtension(bytes, blob.type);
  const name = `${crypto.randomUUID()}.${extension}`;
  let assets;
  try {
    assets = await directory.getDirectoryHandle("assets", { create: true });
  } catch (error) {
    throw translateFilesystemError(error, { entry: "assets" });
  }
  if (await existingFile(assets, name)) {
    throw new CollectionError("asset_exists", "图片文件已存在，未覆盖该文件。");
  }
  let fileHandle;
  try {
    fileHandle = await assets.getFileHandle(name, { create: true });
  } catch (error) {
    throw translateFilesystemError(error, { entry: `assets/${name}`, kind: "asset" });
  }
  await commitFile(fileHandle, blob, { entry: `assets/${name}`, kind: "asset" });
  return `assets/${name}`;
}

export async function readAssetFile(directory, path) {
  await requireDirectoryPermission(directory);
  if (!ASSET_PATH.test(path)) throw new CollectionError("invalid_asset_path", "图片路径无效。");
  let assets;
  try {
    assets = await directory.getDirectoryHandle("assets");
  } catch (error) {
    throw translateFilesystemError(error, { entry: "assets", kind: "asset" });
  }
  try {
    return await (await assets.getFileHandle(path.slice("assets/".length))).getFile();
  } catch (error) {
    throw translateFilesystemError(error, { entry: path, kind: "asset" });
  }
}

export async function removeUnusedAssets(directory, before, after) {
  const retained = referencedAssets(after);
  const removed = [...referencedAssets(before)].filter((path) => !retained.has(path));
  if (!removed.length) return;
  let assets;
  try {
    assets = await directory.getDirectoryHandle("assets");
  } catch (error) {
    if (error?.name === "NotFoundError") return;
    throw translateFilesystemError(error, { entry: "assets" });
  }
  for (const path of removed) {
    // Only generated asset paths from the validated previous file can be removed.
    if (!ASSET_PATH.test(path)) continue;
    try { await assets.removeEntry(path.slice("assets/".length)); }
    catch (error) {
      if (error?.name !== "NotFoundError") throw translateFilesystemError(error, { entry: path, kind: "asset" });
    }
  }
}

// One worker instance owns this queue. Failed operations do not poison later operations.
export function createOperationQueue() {
  let tail = Promise.resolve();
  return function enqueue(operation) {
    const result = tail.then(operation);
    tail = result.catch(() => {});
    return result;
  };
}
