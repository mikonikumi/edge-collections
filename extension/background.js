import { CollectionError, applyCollectionMutation, createCollectionData, selectContent } from "./model.js";
import {
  commitCollectionFile, createOperationQueue, directoryPermission, getDirectoryHandle, getPreferences,
  readAssetFile, readCollectionFile, removeUnusedAssets, setPreferences, writeAssetFile,
} from "./storage.js";
import { captureContext, captureTab, fetchImageBlob, isCollectableUrl, normalizeCapture } from "./capture.js";

const POPUP_URL = "collection.html?popup=1";
const TAB_CAPTURE_CONCURRENCY = 4;

const commitQueue = createOperationQueue();
const preferencesQueue = createOperationQueue();
const enqueueMenus = createOperationQueue();
let menuSignature = null;
let pendingCapture = null; // Destination chooser only; no persistent content queue.
let feedback = null;

function state(handle, permission, preferences, data, extra = {}) {
  return {
    directory: {
      configured: Boolean(handle), name: handle?.name ?? null, permission,
      status: !handle ? "unselected" : permission !== "granted" ? "permission_required" : data ? "ready" : "missing_file",
    },
    preferences, data,
    pendingCapture: pendingCapture ? { type: pendingCapture.capture.type, title: pendingCapture.capture.title } : null,
    feedback: null, ...extra,
  };
}

function decodeImage(image) {
  if (!image || typeof image.base64 !== "string" || typeof image.mime !== "string") throw new CollectionError("invalid_image", "图片内容无效。");
  let binary;
  try { binary = atob(image.base64); } catch { throw new CollectionError("invalid_image", "图片内容无法读取。"); }
  return new Blob([Uint8Array.from(binary, (char) => char.charCodeAt(0))], { type: image.mime });
}

function publicError(error) {
  if (error instanceof CollectionError) return { code: error.code, message: error.message };
  const name = error?.name;
  if (name === "TypeMismatchError") return { code: "type_mismatch", message: "所选文件夹中的文件或子目录类型冲突，未覆盖任何内容。", causeName: name };
  if (name === "NotFoundError") return { code: "directory_not_found", message: "所选数据文件夹或文件已不存在，请检查磁盘位置或重新选择文件夹。", causeName: name };
  if (name === "InvalidStateError") return { code: "invalid_state", message: "数据文件夹或文件状态已失效，请重新连接文件夹后再试。", causeName: name };
  if (["NotAllowedError", "SecurityError"].includes(name)) return { code: "permission_required", message: "无法访问数据文件夹，请打开设置重新授权。", causeName: name };
  return { code: "filesystem_error", message: "操作未完成，请检查所选文件夹、磁盘或浏览器权限。", causeName: name };
}

function changed() {
  try {
    const result = globalThis.chrome?.runtime?.sendMessage?.({ channel: "edge-collections", type: "state.changed" });
    if (result && typeof result.catch === "function") result.catch(() => {});
  } catch { /* No extension views listening. */ }
}

function rebuildMenus(data, { force = false } = {}) {
  return enqueueMenus(async () => {
    if (!globalThis.chrome?.contextMenus) return;
    const signature = JSON.stringify(data?.collections.map(({ id, name }) => ({ id, name })) ?? []);
    if (!force && signature === menuSignature) return;
    await chrome.contextMenus.removeAll();
    chrome.contextMenus.create({ id: "collections-root", title: "添加到集锦", contexts: ["page", "link", "image", "selection"] });
    for (const collection of data?.collections ?? []) {
      chrome.contextMenus.create({ id: `collection:${collection.id}`, parentId: "collections-root", title: collection.name, contexts: ["page", "link", "image", "selection"] });
    }
    chrome.contextMenus.create({ id: "collection-new", parentId: "collections-root", title: "新建集锦…", contexts: ["page", "link", "image", "selection"] });
    menuSignature = signature;
  });
}

async function readContext() {
  const handle = await getDirectoryHandle();
  const permission = await directoryPermission(handle);
  const preferences = await getPreferences();
  const data = permission === "granted" ? await readCollectionFile(handle) : null;
  return { handle, permission, preferences, data };
}

async function readReadyContext() {
  const handle = await getDirectoryHandle();
  const permission = await directoryPermission(handle);
  const preferences = await getPreferences();
  const data = await readCollectionFile(handle);
  if (!data) throw new CollectionError("data_missing", "数据文件尚未建立，请打开设置连接文件夹。");
  return { handle, permission, preferences, data };
}

async function finishCommit(handle, permission, preferences, before, next, extra = {}, options = {}) {
  await commitCollectionFile(handle, next);
  options.onCommitted?.();
  const warnings = [...(extra.warnings ?? [])];
  try { await removeUnusedAssets(handle, before, next); }
  catch { warnings.push("内容已保存，部分不再使用的图片文件未能清理。"); }
  await rebuildMenus(next).catch(() => {});
  changed();
  return state(handle, permission, preferences, next, { ...extra, warnings });
}

async function fetchFirstFaviconBlob(candidates, tabId) {
  for (const candidate of candidates) {
    try {
      return await fetchImageBlob(candidate, { tabId });
    } catch {
      // Try next candidate; a page is usable without an unavailable or unsupported favicon.
    }
  }
  return null;
}

// Runs outside commitQueue: performs tab/network fetching into in-memory Blobs.
async function prepareCapturedItem(input, tabId) {
  const capture = normalizeCapture(input);
  const item = { type: capture.type, title: capture.title, sourceUrl: capture.sourceUrl };
  if (capture.type === "quote") item.text = capture.text;
  if (capture.product) item.product = capture.product;

  let imageBlob = null;
  if (capture.type === "image") {
    imageBlob = await fetchImageBlob(capture.imageUrl, { tabId });
  }

  const faviconCandidates = capture.faviconUrls?.length
    ? capture.faviconUrls
    : capture.faviconUrl ? [capture.faviconUrl] : [];

  const [previewBlob, faviconBlob] = await Promise.all([
    capture.previewUrl
      ? fetchImageBlob(capture.previewUrl, { tabId }).catch(() => { item.previewUnavailable = true; return null; })
      : Promise.resolve(null),
    faviconCandidates.length
      ? fetchFirstFaviconBlob(faviconCandidates, tabId)
      : Promise.resolve(null),
  ]);

  return { item, imageBlob, previewBlob, faviconBlob };
}

// Runs inside commitQueue after target collection validation.
async function materializePreparedItem(handle, prepared) {
  const item = { ...prepared.item };
  if (prepared.imageBlob) {
    item.asset = await writeAssetFile(handle, prepared.imageBlob);
  }
  if (prepared.previewBlob) {
    try { item.previewAsset = await writeAssetFile(handle, prepared.previewBlob); }
    catch { item.previewUnavailable = true; }
  }
  if (prepared.faviconBlob) {
    try { item.faviconAsset = await writeAssetFile(handle, prepared.faviconBlob); }
    catch { /* A page is usable without an unavailable or unsupported favicon. */ }
  }
  return item;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const count = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: count }, async () => {
    while (true) {
      const index = cursor++;
      if (index >= items.length) break;
      results[index] = await worker(items[index], index);
    }
  }));
  return results;
}

async function openScope(data, message) {
  const urls = selectContent(data, message.scope).flatMap(({ items }) => items.filter((item) => item.type !== "note").map((item) => item.sourceUrl));
  if (!urls.length) throw new CollectionError("no_links", "所选内容没有可打开的网页。");
  if (message.target === "newWindow") {
    await chrome.windows.create({ url: urls });
    return { opened: urls.length };
  }
  let opened = 0;
  try {
    for (const url of urls) {
      await chrome.tabs.create({ url, windowId: message.windowId, active: opened === 0 });
      opened++;
    }
  } catch (cause) {
    if (!opened) throw new CollectionError("open_failed", "网页没有打开，请检查浏览器状态。", { cause });
    return { opened, warning: `已打开 ${opened} 个网页，其他网页打开失败。` };
  }
  return { opened };
}

async function dispatch(message) {
  if (message.type === "preferences.set") {
    return preferencesQueue(async () => {
      const preferences = await setPreferences(message.patch);
      if (message.patch?.pinned !== undefined) {
        await chrome.action.setPopup({ popup: preferences.pinned ? "" : POPUP_URL });
      }
      changed();
      return preferences;
    });
  }
  if (message.type === "commands.get") return chrome.commands.getAll();
  if (message.type === "capture.cancel") { pendingCapture = null; return { cancelled: true }; }

  // Read-only RPCs do not wait on commitQueue.
  if (message.type === "state.get") {
    const { handle, permission, preferences, data } = await readContext();
    await rebuildMenus(data).catch(() => {});
    const currentFeedback = feedback;
    feedback = null;
    return state(handle, permission, preferences, data, { feedback: currentFeedback });
  }
  if (message.type === "directory.sync") {
    const { handle, permission, preferences, data } = await readContext();
    await rebuildMenus(data, { force: true }).catch(() => {});
    changed();
    return state(handle, permission, preferences, data);
  }
  if (message.type === "asset.get") {
    const handle = await getDirectoryHandle();
    const file = await readAssetFile(handle, message.path);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32768) binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    const mime = { png: "image/png", jpg: "image/jpeg", gif: "image/gif", webp: "image/webp" }[message.path.split(".").at(-1)];
    return { base64: btoa(binary), mime };
  }

  if (message.type === "directory.initialize") {
    return commitQueue(async () => {
      const handle = await getDirectoryHandle();
      const permission = await directoryPermission(handle);
      const preferences = await getPreferences();
      const data = await readCollectionFile(handle);
      if (data) {
        await rebuildMenus(data, { force: true }).catch(() => {});
        changed();
        return state(handle, permission, preferences, data);
      }
      const initial = createCollectionData();
      await commitCollectionFile(handle, initial);
      await rebuildMenus(initial, { force: true }).catch(() => {});
      changed();
      return state(handle, permission, preferences, initial);
    });
  }

  if (message.type === "scope.open") {
    const { data } = await readReadyContext();
    const selected = selectContent(data, message.scope);
    const result = await openScope(data, message);
    const touchedPairs = [];
    let remaining = result.opened;
    for (const { collection, items } of selected) {
      for (const item of items.filter((entry) => entry.type !== "note")) {
        if (remaining-- <= 0) break;
        touchedPairs.push([collection.id, item.id]);
      }
    }
    try {
      await commitQueue(async () => {
        const current = await readContext();
        if (!current.data) return;
        let next = current.data;
        for (const [collectionId, itemId] of touchedPairs) {
          const collection = next.collections.find((entry) => entry.id === collectionId);
          if (!collection?.items.some((entry) => entry.id === itemId)) continue;
          next = applyCollectionMutation(next, { type: "item.touch", collectionId, itemId });
        }
        await finishCommit(current.handle, current.permission, current.preferences, current.data, next);
      });
    } catch {
      result.warning = [result.warning, "网页已打开，但最近使用时间未能保存。"].filter(Boolean).join(" ");
    }
    return result;
  }

  if (message.type === "capture.prepare") {
    const { handle, permission, preferences, data } = await readReadyContext();
    const capture = await captureContext(message.info, message.tab);
    pendingCapture = { capture, tabId: typeof message.tab?.id === "number" ? message.tab.id : undefined };
    changed();
    return state(handle, permission, preferences, data);
  }

  if (message.type === "capture.allTabs") {
    if (typeof message.name !== "string" || !message.name.trim()) {
      throw new CollectionError("invalid_data", "集锦名称不能为空。");
    }
    await readReadyContext();
    const tabs = [...await chrome.tabs.query({ currentWindow: true })].sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    const collected = await mapWithConcurrency(tabs, TAB_CAPTURE_CONCURRENCY, async (tab) => {
      if (!isCollectableUrl(tab.url)) return { skipped: true };
      try {
        const capture = await captureTab(tab);
        const prepared = await prepareCapturedItem(capture, tab.id);
        return { skipped: false, prepared };
      } catch {
        return { skipped: true };
      }
    });
    const savedEntries = collected.filter((entry) => !entry.skipped);
    const skipped = collected.length - savedEntries.length;
    if (!savedEntries.length) throw new CollectionError("no_collectable_tabs", "当前窗口没有可保存的普通网页标签。");

    return commitQueue(async () => {
      const { handle, permission, preferences, data } = await readReadyContext();
      let next = applyCollectionMutation(data, { type: "collection.create", name: message.name });
      const collectionId = next.collections.at(-1).id;
      for (const { prepared } of savedEntries) {
        const item = await materializePreparedItem(handle, prepared);
        next = applyCollectionMutation(next, { type: "item.add", collectionId, item });
      }
      return finishCommit(handle, permission, preferences, data, next, {
        collectionId,
        message: `已保存 ${savedEntries.length} 个网页${skipped ? `，跳过 ${skipped} 个受限或无法读取的标签` : ""}。`,
      });
    });
  }

  if (["capture.current", "capture.drop", "capture.context", "capture.commitPending"].includes(message.type)) {
    const pre = await readReadyContext();
    let capture;
    let tabId;
    if (message.type === "capture.current") {
      const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
      tabId = activeTab?.id;
      capture = await captureTab(activeTab);
    } else if (message.type === "capture.context") {
      tabId = message.tab?.id;
      capture = await captureContext(message.info, message.tab);
    } else if (message.type === "capture.drop") {
      capture = normalizeCapture(message.capture);
      if (typeof message.tabId === "number") {
        tabId = message.tabId;
      } else if (typeof globalThis.chrome?.tabs?.query === "function") {
        try {
          const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
          if (typeof activeTab?.id === "number" && activeTab.url === capture.sourceUrl) {
            tabId = activeTab.id;
          }
        } catch { /* Optional tab context for drop fallback. */ }
      }
    } else {
      if (!pendingCapture) throw new CollectionError("capture_expired", "这次收集已失效，请在网页上重新收集。");
      capture = pendingCapture.capture;
      tabId = pendingCapture.tabId;
    }

    if (!(message.type === "capture.commitPending" && message.name)) {
      if (!pre.data.collections.some((entry) => entry.id === message.collectionId)) {
        throw new CollectionError("not_found", "请选择目标集锦。");
      }
    }

    const prepared = await prepareCapturedItem(capture, tabId);

    return commitQueue(async () => {
      const { handle, permission, preferences, data } = await readReadyContext();
      let next = data;
      let collectionId = message.collectionId;
      if (message.type === "capture.commitPending" && message.name) {
        next = applyCollectionMutation(data, { type: "collection.create", name: message.name });
        collectionId = next.collections.at(-1).id;
      }
      if (!next.collections.some((entry) => entry.id === collectionId)) {
        throw new CollectionError("not_found", "请选择目标集锦。");
      }
      if (message.beforeId != null) {
        const targetCollection = next.collections.find((entry) => entry.id === collectionId);
        if (!targetCollection.items.some((entry) => entry.id === message.beforeId)) {
          throw new CollectionError("not_found", "目标位置已不存在。");
        }
      }
      const item = await materializePreparedItem(handle, prepared);
      next = applyCollectionMutation(next, { type: "item.add", collectionId, beforeId: message.beforeId, item });
      return finishCommit(handle, permission, preferences, data, next, { collectionId }, {
        onCommitted: message.type === "capture.commitPending" ? () => { pendingCapture = null; } : undefined,
      });
    });
  }

  return commitQueue(async () => {
    const { handle, permission, preferences, data } = await readReadyContext();
    let next;
    if (message.type === "image.add") {
      if (!data.collections.some((entry) => entry.id === message.collectionId)) throw new CollectionError("not_found", "集锦已不存在。");
      const asset = await writeAssetFile(handle, decodeImage(message.image));
      next = applyCollectionMutation(data, { type: "item.add", collectionId: message.collectionId, item: { type: "image", title: message.title, sourceUrl: message.sourceUrl, asset } });
    } else {
      const allowed = ["collection.create", "collection.rename", "collection.delete", "collection.move", "collection.touch", "collections.sort", "item.add", "item.update", "item.delete", "item.move", "item.touch", "items.sort"];
      if (!allowed.includes(message.type)) throw new CollectionError("unknown_operation", "暂不支持此操作。");
      if (message.type === "item.add" && (message.item?.type === "image" || message.item?.asset || message.item?.previewAsset || message.item?.faviconAsset)) throw new CollectionError("invalid_operation", "图片请通过图片保存入口写入。");
      next = applyCollectionMutation(data, message);
    }
    return finishCommit(handle, permission, preferences, data, next);
  });
}

export function handleRuntimeMessage(message) {
  if (!message || message.channel !== "edge-collections" || typeof message.type !== "string") {
    return Promise.reject(new CollectionError("invalid_message", "消息格式无效。"));
  }
  return dispatch(message);
}

globalThis.chrome?.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id || !sender.url?.startsWith(chrome.runtime.getURL(""))) return false;
  if (message?.channel !== "edge-collections" || message.type === "state.changed") return false;
  handleRuntimeMessage(message).then((result) => sendResponse({ ok: true, result }), (error) => sendResponse({ ok: false, error: publicError(error) }));
  return true;
});

async function restoreEntrypoints() {
  try {
    const preferences = await getPreferences();
    await chrome.action.setPopup({ popup: preferences.pinned ? "" : POPUP_URL });
    const handle = await getDirectoryHandle();
    const data = await directoryPermission(handle) === "granted" ? await readCollectionFile(handle) : null;
    await rebuildMenus(data, { force: true });
  } catch { await rebuildMenus(null, { force: true }).catch(() => {}); }
}
globalThis.chrome?.runtime?.onInstalled?.addListener(restoreEntrypoints);
globalThis.chrome?.runtime?.onStartup?.addListener(restoreEntrypoints);
globalThis.chrome?.action?.onClicked?.addListener((tab) => {
  chrome.sidePanel.open({ windowId: tab.windowId }).catch(async () => {
    feedback = { message: "当前 Edge 的扩展侧栏打开失败，请检查浏览器侧栏设置。", error: true };
    await chrome.action?.setBadgeText?.({ text: "!" });
    changed();
  });
});
globalThis.chrome?.contextMenus?.onClicked?.addListener(async (info, tab) => {
  if (info.menuItemId !== "collection-new" && !String(info.menuItemId).startsWith("collection:")) return;
  try {
    if (info.menuItemId === "collection-new") {
      // Open directly in the context-menu gesture, including a newly started worker.
      // This chooser uses the side panel without changing the toolbar's pin preference.
      try { await chrome.sidePanel.open({ windowId: tab.windowId }); }
      catch (cause) { throw new CollectionError("open_failed", "集锦侧栏未能打开，请检查 Edge 的侧栏设置后重新收集。", { cause }); }
      await handleRuntimeMessage({ channel: "edge-collections", type: "capture.prepare", info, tab });
    } else {
      await handleRuntimeMessage({ channel: "edge-collections", type: "capture.context", collectionId: info.menuItemId.slice("collection:".length), info, tab });
      feedback = { message: "已保存到所选集锦。", error: false };
      await chrome.action?.setBadgeText?.({ text: "✓" });
      changed();
    }
  } catch (error) {
    feedback = { ...publicError(error), error: true };
    await chrome.action?.setBadgeText?.({ text: "!" });
    changed();
    if (["directory_required", "permission_required", "data_missing"].includes(feedback.code)) {
      chrome.runtime?.openOptionsPage?.();
    }
  }
});
