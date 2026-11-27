import { orderedCollections, orderedItems, referencedAssets } from "./model.js";
import { directoryPermission, getDirectoryHandle, readCollectionFile, rememberDirectoryHandle } from "./storage.js";
import { readDroppedContent } from "./capture.js";
import { NOTE_COLORS, noteHtml, sanitizeRichHtml } from "./notes.js";
import { copyContent } from "./clipboard.js";
import { rpc } from "./rpc.js";

const $ = (selector) => document.querySelector(selector);
const params = new URLSearchParams(location.search);
const isPanel = params.has("panel");
const isPopup = params.has("popup");

const header = $(".panel-header");
const normalToolbar = $("#normal-toolbar");
const pinButton = $("#pin");
const moreButton = $("#more");
const closeButton = $("#close");
const status = $("#status");
const content = $("#content");
const list = $("#collections");
const detail = $("#detail");
const menu = $("#menu");
const nameDialog = $("#name-dialog");
const noteDialog = $("#note-dialog");
const confirmDialog = $("#confirm-dialog");
const editor = $("#note-editor");
const setupButton = $("#setup");
const secondaryDirectoryButton = $("#directory-secondary");

let data = null;
let currentId = null;
let preferences = {};
let lastDirectory = { status: "unselected", name: null };
let directoryHandle = null;
let directoryBusy = false;
let initialized = false;
let inFlight = 0;
let generation = 0;
let selectedIds = new Set();
let nameAction;
let noteAction;
let noteBackground = NOTE_COLORS[0];
let savedRange;
let shortcut = "";
let draggingKind = null;
let confirmResolver = null;
let primaryDirectoryAction = "openOptions";
let secondaryDirectoryAction = null;

const assetCache = new Map();
const assetResolved = new Map();
const INTERNAL_MIME = "application/x-edge-collections-internal";
const MORE_SVG = '<svg class="icon" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true"><circle cx="3.25" cy="8" r="1.25"/><circle cx="8" cy="8" r="1.25"/><circle cx="12.75" cy="8" r="1.25"/></svg>';
const PLUS_SVG = '<svg class="icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><path d="M8 3.2v9.6M3.2 8h9.6"/></svg>';

document.body.classList.add(isPanel ? "panel" : isPopup ? "popup" : "tab-view");
syncChrome(null);

function report(message = "", error = false) {
  status.textContent = message;
  status.hidden = !message;
  status.classList.toggle("error", error);
}

function formatDirectoryError(error) {
  if (!error) return "操作未完成，请检查所选文件夹后重试。";
  if ((error.name === "CollectionError" || error.code) && error.message) return error.message;
  if (error.name === "TypeMismatchError") return "所选文件夹中存在与 collections.json 同名的子文件夹，请更换文件夹或先移走该子文件夹。";
  if (error.name === "NotFoundError") return "找不到所选文件夹或数据文件，可能已被移动、删除或磁盘未就绪，请重新选择文件夹。";
  if (error.name === "InvalidStateError") return "文件夹状态已失效，请重新选择数据文件夹。";
  if (error.name === "NotAllowedError" || error.name === "SecurityError") return "未取得文件夹读写权限，请重新授权或更换文件夹。";
  return error.message || "操作未完成，请检查所选文件夹后重试。";
}

function el(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function pruneAssetCache(currentData) {
  if (!currentData) {
    assetCache.clear();
    assetResolved.clear();
    return;
  }
  const active = referencedAssets(currentData);
  for (const key of assetCache.keys()) {
    if (!active.has(key)) {
      assetCache.delete(key);
      assetResolved.delete(key);
    }
  }
}

function assetUrl(path) {
  if (!assetCache.has(path)) {
    const pending = rpc("asset.get", { path })
      .then((asset) => {
        const url = `data:${asset.mime};base64,${asset.base64}`;
        if (assetCache.get(path) === pending) assetResolved.set(path, url);
        return url;
      })
      .catch((error) => {
        if (assetCache.get(path) === pending) {
          assetCache.delete(path);
          assetResolved.delete(path);
        }
        throw error;
      });
    assetCache.set(path, pending);
  }
  return assetCache.get(path);
}

function image(path, className, title) {
  const element = el("img", className);
  element.alt = title;
  if (assetResolved.has(path)) {
    element.src = assetResolved.get(path);
    return element;
  }
  const version = generation;
  assetUrl(path).then((url) => { if (version === generation) element.src = url; }).catch(() => {
    if (version === generation) element.replaceWith(el("div", `${className} media-placeholder`, "图片不可用"));
  });
  return element;
}

function currentCollection() { return data?.collections.find((entry) => entry.id === currentId); }
function scope(selected = false) {
  return currentId ? { collectionId: currentId, ...(selected ? { itemIds: [...selectedIds] } : {}) }
    : selected ? { collectionIds: [...selectedIds] } : {};
}

async function setPreference(patch) {
  inFlight++;
  try {
    preferences = await rpc("preferences.set", { patch });
    return preferences;
  } finally {
    inFlight--;
  }
}

function syncChrome(collection) {
  closeButton.hidden = !isPopup;
  if (isPanel && !collection) {
    header.hidden = true;
    if (pinButton.parentElement !== normalToolbar) {
      normalToolbar.insertBefore(pinButton, moreButton);
    }
  } else {
    header.hidden = false;
    if (pinButton.parentElement !== header) {
      header.insertBefore(pinButton, closeButton);
    }
  }
}

function setDirectoryButtonsDisabled(disabled) {
  setupButton.disabled = disabled;
  secondaryDirectoryButton.disabled = disabled;
}

function renderDirectoryRequired(directory, errorMessage = "") {
  const statusCode = directory?.status || "unselected";
  const name = directory?.name || directoryHandle?.name || "";
  const canInPlace = !isPopup;
  const heading = $("#directory-heading");
  const message = $("#directory-message");
  const hint = $("#directory-hint");

  secondaryDirectoryAction = null;
  secondaryDirectoryButton.hidden = true;

  if (statusCode === "permission_required") {
    heading.textContent = "重新授权数据文件夹";
    message.textContent = name
      ? `需要重新授权「${name}」，原有集锦仍在所选文件夹中。`
      : "需要重新授权数据文件夹，原有集锦仍在所选文件夹中。";
    if (canInPlace) {
      setupButton.textContent = name ? `重新授权「${name}」` : "重新授权数据文件夹";
      primaryDirectoryAction = "reconnect";
      secondaryDirectoryButton.textContent = "更换文件夹";
      secondaryDirectoryButton.hidden = false;
      secondaryDirectoryAction = "choose";
      hint.textContent = "提示：Edge 弹出权限确认时如提供持久访问选项，允许后可减少重启后的重复授权。";
    } else {
      setupButton.textContent = "在设置页重新授权";
      primaryDirectoryAction = "openOptions";
      hint.textContent = "工具栏浮层打开系统授权框会自动关闭，将在独立设置页完成授权。Edge 权限提示中允许持久访问可减少重复授权。";
    }
    hint.hidden = false;
  } else if (statusCode === "missing_file") {
    heading.textContent = "建立集锦文件";
    message.textContent = name
      ? `文件夹「${name}」中还没有 collections.json，可立即建立开始使用。`
      : "所选文件夹还没有集锦文件。";
    if (canInPlace) {
      setupButton.textContent = "建立集锦文件";
      primaryDirectoryAction = "initialize";
      secondaryDirectoryButton.textContent = "更换文件夹";
      secondaryDirectoryButton.hidden = false;
      secondaryDirectoryAction = "choose";
      hint.textContent = "已有其他文件会保持不变，不会覆盖无关内容。";
    } else {
      setupButton.textContent = "在设置页建立文件";
      primaryDirectoryAction = "openOptions";
      hint.textContent = "将在设置页建立集锦文件；已有其他文件保持不变。";
    }
    hint.hidden = false;
  } else if (statusCode === "error") {
    heading.textContent = "数据文件夹暂不可用";
    message.textContent = errorMessage || "无法读取所选数据文件夹，请检查磁盘或重新选择。";
    if (canInPlace) {
      setupButton.textContent = "更换文件夹";
      primaryDirectoryAction = "choose";
      secondaryDirectoryButton.textContent = "重试连接";
      secondaryDirectoryButton.hidden = false;
      secondaryDirectoryAction = "refresh";
      hint.textContent = name ? `当前记住的文件夹：${name}。内容不会改存到浏览器中。` : "内容不会改存到浏览器中。";
    } else {
      setupButton.textContent = "打开数据文件夹设置";
      primaryDirectoryAction = "openOptions";
      hint.textContent = name ? `当前记住的文件夹：${name}。内容不会改存到浏览器中。` : "内容不会改存到浏览器中。";
    }
    hint.hidden = false;
  } else {
    heading.textContent = "连接你的数据文件夹";
    message.textContent = "请选择位于 D、E 等非 C 盘的专用文件夹，集锦和图片会直接保存在其中。";
    if (canInPlace) {
      setupButton.textContent = "选择数据文件夹";
      primaryDirectoryAction = "choose";
      hint.textContent = "提示：Edge 弹出权限确认时如提供持久访问选项，允许后可减少重启后的重复授权。";
    } else {
      setupButton.textContent = "打开设置选择文件夹";
      primaryDirectoryAction = "openOptions";
      hint.textContent = "工具栏浮层无法保留系统文件夹选择器，将在独立设置页完成选择。";
    }
    hint.hidden = false;
  }
  setDirectoryButtonsDisabled(directoryBusy);
}

async function runDirectoryAction(action) {
  if (!action || directoryBusy) return;
  if (action === "openOptions") {
    chrome.runtime.openOptionsPage();
    return;
  }
  if (action === "refresh") {
    await refresh();
    return;
  }
  if (action === "reconnect") {
    if (!directoryHandle || typeof directoryHandle.requestPermission !== "function") {
      chrome.runtime.openOptionsPage();
      return;
    }
    directoryBusy = true;
    setDirectoryButtonsDisabled(true);
    try {
      // directoryHandle was pre-loaded on refresh(); calling requestPermission synchronously preserves user activation.
      const permission = await directoryHandle.requestPermission({ mode: "readwrite" });
      if (permission !== "granted") throw new Error("未取得授权，集锦内容没有保存。");
      inFlight++;
      try {
        const result = await rpc("directory.sync");
        render(result);
        report([result.feedback?.message, ...(result.warnings || [])].filter(Boolean).join(" "), Boolean(result.feedback?.error));
      } finally {
        inFlight--;
      }
    } catch (error) {
      report(formatDirectoryError(error), true);
    } finally {
      directoryBusy = false;
      setDirectoryButtonsDisabled(false);
    }
    return;
  }
  if (action === "choose") {
    if (typeof window.showDirectoryPicker !== "function") {
      chrome.runtime.openOptionsPage();
      return;
    }
    directoryBusy = true;
    setDirectoryButtonsDisabled(true);
    try {
      // Calling showDirectoryPicker before any await preserves user activation.
      const selected = await window.showDirectoryPicker({ id: "edge-collections", mode: "readwrite" });
      if (await directoryPermission(selected) !== "granted") throw new Error("未取得文件夹读写权限。");
      await readCollectionFile(selected);
      await rememberDirectoryHandle(selected);
      directoryHandle = selected;
      inFlight++;
      try {
        const result = await rpc("directory.initialize");
        render(result);
        report("已连接数据文件夹。");
      } finally {
        inFlight--;
      }
    } catch (error) {
      if (error?.name === "AbortError") report("已取消选择，原文件夹保持不变。");
      else report(formatDirectoryError(error), true);
    } finally {
      directoryBusy = false;
      setDirectoryButtonsDisabled(false);
    }
    return;
  }
  if (action === "initialize") {
    directoryBusy = true;
    setDirectoryButtonsDisabled(true);
    report("正在建立集锦文件…");
    inFlight++;
    try {
      const result = await rpc("directory.initialize");
      render(result);
      report("已建立集锦文件。");
    } catch (error) {
      report(formatDirectoryError(error), true);
    } finally {
      inFlight--;
      directoryBusy = false;
      setDirectoryButtonsDisabled(false);
    }
  }
}

function selectionChanged() {
  $("#selection-toolbar").hidden = !selectedIds.size;
  normalToolbar.hidden = Boolean(selectedIds.size);
  $("#selection-count").textContent = `已选择 ${selectedIds.size} 项`;
  document.body.classList.toggle("selecting", Boolean(selectedIds.size));
  for (const checkbox of document.querySelectorAll(".row-check")) checkbox.checked = selectedIds.has(checkbox.dataset.id);
}

function toggleSelection(id) {
  if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
  selectionChanged();
}

function createRowControls(row, id, contextActions) {
  row.dataset.roving = "true";
  row.dataset.id = id;
  row.tabIndex = 0;
  const checkbox = el("input", "row-check");
  checkbox.type = "checkbox";
  checkbox.dataset.id = id;
  checkbox.setAttribute("aria-label", "选择此项");
  checkbox.checked = selectedIds.has(id);
  checkbox.addEventListener("click", (event) => { event.stopPropagation(); toggleSelection(id); });
  const more = el("button", "row-more");
  more.type = "button";
  more.innerHTML = MORE_SVG;
  more.setAttribute("aria-label", "此项的更多操作");
  more.title = "更多";
  more.addEventListener("click", (event) => { event.stopPropagation(); showMenu(contextActions(), more.getBoundingClientRect()); });
  row.addEventListener("contextmenu", (event) => { event.preventDefault(); showMenu(contextActions(), { left: event.clientX, bottom: event.clientY }); });
  return { checkbox, more };
}

function attachDrag(row, contentInfo) {
  row.draggable = true;
  row.addEventListener("dragstart", (event) => {
    draggingKind = contentInfo.kind;
    event.dataTransfer.setData(INTERNAL_MIME, JSON.stringify(contentInfo));
    event.dataTransfer.effectAllowed = "move";
  });
  row.addEventListener("dragend", () => {
    draggingKind = null;
    clearDropTargets();
  });
}

function clearDropTargets() {
  for (const element of document.querySelectorAll(".drop-target,.drop-before")) {
    element.classList.remove("drop-target", "drop-before");
  }
}

function setDropCue(target, className) {
  for (const element of document.querySelectorAll(".drop-target,.drop-before")) {
    if (element !== target || !element.classList.contains(className)) {
      element.classList.remove("drop-target", "drop-before");
    }
  }
  target.classList.add(className);
}

function isInternalDrag(event) {
  return Boolean(draggingKind) || Boolean(event.dataTransfer?.types && [...event.dataTransfer.types].includes(INTERNAL_MIME));
}

function readTransferSnapshot(event) {
  // Copy transfer data before awaiting: browser drag data becomes inaccessible after dispatch.
  const types = [INTERNAL_MIME, "application/x-edge-collections", "text/html", "text/plain", "text/uri-list"];
  const snapshot = new Map(types.map((type) => [type, event.dataTransfer.getData(type)]));
  return { getData: (type) => snapshot.get(type) || "" };
}

async function handleDropTransfer(transfer, destinationId, beforeId = null) {
  const internal = transfer.getData(INTERNAL_MIME);
  if (internal) {
    const dragged = JSON.parse(internal);
    if (dragged.kind === "collection") {
      if (destinationId === dragged.id) return;
      await mutate("collection.move", { collectionId: dragged.id, beforeId: destinationId ?? null });
    } else {
      if (!destinationId) return;
      if (dragged.collectionId === destinationId && dragged.id === beforeId) return;
      await mutate("item.move", {
        collectionId: dragged.collectionId,
        itemId: dragged.id,
        destinationCollectionId: destinationId,
        beforeId: beforeId ?? null,
      });
    }
  } else {
    if (!destinationId) return;
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    const capture = readDroppedContent(transfer, { sourceUrl: tab?.url, title: tab?.title });
    await mutate("capture.drop", { collectionId: destinationId, beforeId: beforeId ?? null, capture });
  }
}

function acceptDrop(target, mode, collectionId, beforeId = null) {
  target.addEventListener("dragover", (event) => {
    if (!data) return;
    const internal = isInternalDrag(event);
    if (mode === "content" && !currentId && !internal) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = internal ? "move" : "copy";
    const cue = mode === "card"
      ? "drop-before"
      : mode === "collection-row"
        ? (internal ? "drop-before" : "drop-target")
        : "drop-target";
    setDropCue(target, cue);
  });
  target.addEventListener("dragleave", (event) => {
    if (event.relatedTarget && target.contains(event.relatedTarget)) return;
    target.classList.remove("drop-target", "drop-before");
  });
  target.addEventListener("drop", async (event) => {
    if (!data) return;
    const internal = isInternalDrag(event);
    if (mode === "content" && !currentId && !internal) return;
    event.preventDefault();
    event.stopPropagation();
    const transfer = readTransferSnapshot(event);
    draggingKind = null;
    clearDropTargets();
    const destinationId = typeof collectionId === "function" ? collectionId() : collectionId;
    try {
      await handleDropTransfer(transfer, destinationId, beforeId);
    } catch (error) {
      report(error.message, true);
    }
  });
}

function renderRows() {
  list.replaceChildren();
  for (const collection of orderedCollections(data)) {
    const row = el("li", "collection-row");
    row.setAttribute("role", "button");
    row.setAttribute("aria-label", `${collection.name}，${collection.items.length} 个条目`);
    const { checkbox, more } = createRowControls(row, collection.id, () => collectionActions(collection));
    const cover = el("div", "cover");
    const first = orderedItems(collection).find((item) => item.asset || item.previewAsset);
    if (first) cover.append(image(first.asset || first.previewAsset, "", "集锦封面"));
    else cover.innerHTML = '<svg viewBox="0 0 32 32" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="5" y="7" width="22" height="21" rx="2"/><path d="M10 3h17a3 3 0 0 1 3 3v18M10 13h12M10 18h12M10 23h8"/></svg>';
    const information = el("div", "collection-info");
    information.append(el("span", "collection-name", collection.name), el("span", "collection-count", `${collection.items.length} 个条目`));
    const add = el("button", "cover-add");
    add.type = "button";
    add.innerHTML = PLUS_SVG;
    add.setAttribute("aria-label", `将当前页添加到${collection.name}`);
    add.title = `将当前页添加到${collection.name}`;
    add.addEventListener("click", (event) => { event.stopPropagation(); mutate("capture.current", { collectionId: collection.id }); });
    row.append(checkbox, cover, information, add, more);
    row.addEventListener("click", () => selectedIds.size ? toggleSelection(collection.id) : openCollection(collection.id));
    attachDrag(row, { kind: "collection", id: collection.id });
    acceptDrop(row, "collection-row", collection.id, null);
    list.append(row);
  }
}

function renderItems(collection) {
  const items = $("#items");
  items.replaceChildren();
  const ordered = orderedItems(collection);
  for (const item of ordered) {
    const card = el("li", `card ${item.type}-card`);
    card.setAttribute("role", "button");
    card.setAttribute("aria-label", `${item.title}，${{ page: "网页", image: "图片", quote: "摘录", note: "笔记" }[item.type]}`);
    const { checkbox, more } = createRowControls(card, item.id, () => itemActions(collection, item));
    const controls = el("div", "card-controls");
    controls.append(checkbox, more);
    card.append(controls);
    if (item.type === "image") card.append(image(item.asset, "full-image", item.title));
    const title = el("div", "card-title", item.title);
    if (item.type === "page") {
      const body = el("div", "page-body");
      const information = el("div", "card-title");
      information.append(title);
      if (item.product) {
        const parts = [];
        if (item.product.price) parts.push(`${item.product.currency || ""} ${item.product.price}`.trim());
        if (item.product.rating) parts.push(`评分 ${item.product.rating}${item.product.ratingCount ? `（${item.product.ratingCount}）` : ""}`);
        if (parts.length) information.append(el("p", "product", parts.join(" · ")));
      }
      body.append(information);
      body.append(item.previewAsset ? image(item.previewAsset, "preview", "网页预览") : el("div", "preview media-placeholder", "无预览图"));
      card.append(body);
    } else {
      card.append(title);
      if (item.type === "quote") card.append(el("blockquote", "quote-text", item.text));
      if (item.type === "note") {
        card.style.backgroundColor = item.background || NOTE_COLORS[0];
        const contentBody = el("div", "rich-content");
        contentBody.innerHTML = noteHtml(item);
        card.append(contentBody);
      }
    }
    if (item.sourceUrl) {
      const source = el("div", "source");
      if (item.faviconAsset) source.append(image(item.faviconAsset, "", ""));
      source.append(el("span", "", new URL(item.sourceUrl).hostname));
      card.append(source);
    }
    if (item.annotation) {
      const annotation = el("div", "annotation");
      annotation.style.backgroundColor = item.annotation.background || NOTE_COLORS[0];
      annotation.append(el("span", "annotation-label", "附注"));
      const body = el("div", "rich-content");
      body.innerHTML = noteHtml(item.annotation);
      annotation.append(body);
      card.append(annotation);
    }
    card.addEventListener("click", () => {
      if (selectedIds.size) toggleSelection(item.id);
      else if (item.type === "note") editNote(item);
      else openLinks({ collectionId: collection.id, itemIds: [item.id] }, "currentWindow");
    });
    attachDrag(card, { kind: "item", id: item.id, collectionId: collection.id });
    acceptDrop(card, "card", collection.id, item.id);
    items.append(card);
  }
}

function render(result, errorMessage = "") {
  data = result.data;
  if (result.preferences) preferences = result.preferences;
  if (result.directory) lastDirectory = result.directory;
  if (preferences.theme) document.documentElement.dataset.theme = preferences.theme;
  pinButton.setAttribute("aria-pressed", String(Boolean(preferences.pinned)));
  const pinLabel = preferences.pinned ? "取消固定" : "固定到侧栏";
  pinButton.setAttribute("aria-label", pinLabel);
  pinButton.title = pinLabel;
  generation++;
  pruneAssetCache(data);
  if (!initialized && data) { currentId = preferences.lastCollectionId; initialized = true; }
  if (!currentCollection()) currentId = null;
  const collection = currentCollection();
  syncChrome(collection);
  $("#panel-title").textContent = collection?.name || "集锦";
  $("#back").hidden = !collection;
  $("#new-collection").hidden = Boolean(collection);
  $("#add-current").hidden = !collection;
  $("#add-note").hidden = !collection;
  $("#directory-required").hidden = Boolean(data);
  $("#new-collection").disabled = !data;
  list.hidden = Boolean(collection) || !data;
  detail.hidden = !collection;
  if (!data) {
    list.replaceChildren();
    $("#empty").hidden = true;
    selectedIds.clear();
    if (lastDirectory.status === "permission_required" && !directoryHandle) {
      getDirectoryHandle().then((loaded) => { directoryHandle = loaded; }).catch(() => {});
    }
    renderDirectoryRequired(lastDirectory, errorMessage);
    selectionChanged();
    return;
  }
  if (collection) renderItems(collection); else renderRows();
  const ids = new Set((collection ? collection.items : data.collections).map((entry) => entry.id));
  selectedIds = new Set([...selectedIds].filter((id) => ids.has(id)));
  selectionChanged();
  const empty = $("#empty");
  empty.hidden = Boolean(collection ? collection.items.length : data.collections.length);
  empty.replaceChildren();
  if (!empty.hidden) {
    empty.append(
      el("h2", "", collection ? "开始收集你的灵感" : "创建你的第一个集锦"),
      el("p", "", collection ? "添加当前页、拖入网页内容，或写下一条笔记。" : "把网页、图片、摘录和笔记整理在一起。"),
    );
  }
  if (result.feedback) report(result.feedback.message, result.feedback.error);
  if (result.pendingCapture && !nameDialog.open && !noteDialog.open && !confirmDialog.open) {
    showName({ type: "pending" }, "新建集锦", "新建集锦");
  }
}

async function refresh() {
  const handlePromise = getDirectoryHandle().catch(() => null);
  try {
    const [loadedHandle, result] = await Promise.all([handlePromise, rpc("state.get")]);
    directoryHandle = loadedHandle;
    render(result);
    // Replace the previous status with this refresh's feedback, including recovery.
    report([result.feedback?.message, ...(result.warnings || [])].filter(Boolean).join(" "), Boolean(result.feedback?.error));
    await chrome.action.setBadgeText({ text: "" });
  } catch (error) {
    directoryHandle = await handlePromise;
    const message = formatDirectoryError(error);
    render({ data: null, preferences, directory: { status: "error", name: directoryHandle?.name ?? null } }, message);
    report(message, true);
  }
}

async function mutate(type, payload = {}, message = "已保存到所选文件夹。") {
  inFlight++;
  if (message) report("正在保存…");
  try {
    const result = await rpc(type, payload);
    render(result);
    if (message || result.message || result.warnings?.length) {
      report([result.message || message, ...(result.warnings || [])].filter(Boolean).join(" "));
    }
    return result;
  } catch (error) {
    report(error.message, true);
    return null;
  } finally {
    inFlight--;
  }
}

async function openCollection(id) {
  if (!data?.collections.some((entry) => entry.id === id)) {
    await refresh();
    return;
  }
  const previousId = currentId;
  selectedIds.clear();
  currentId = id;
  render({ data, preferences, directory: lastDirectory });
  content.scrollTop = 0;
  inFlight++;
  try {
    const result = await rpc("collection.touch", { collectionId: id });
    data = result.data;
    if (result.preferences) preferences = result.preferences;
    if (result.directory) lastDirectory = result.directory;
    pruneAssetCache(data);
    if (result.warnings?.length) report(result.warnings.join(" "));
    if (currentId === id && !currentCollection()) {
      currentId = null;
      render(result);
    } else if (currentId === id) {
      await rpc("preferences.set", { patch: { lastCollectionId: id } })
        .then((updated) => { preferences = updated; })
        .catch((error) => report(error.message, true));
    }
  } catch (error) {
    if (currentId === id) {
      currentId = previousId && data?.collections.some((entry) => entry.id === previousId) ? previousId : null;
      if (data) render({ data, preferences, directory: lastDirectory });
    }
    report(error.message, true);
  } finally {
    inFlight--;
  }
}

async function openLinks(selectedScope, target) {
  try {
    const currentWindow = await chrome.windows.getCurrent();
    const result = await rpc("scope.open", { scope: selectedScope, target, windowId: currentWindow.id });
    report(result.warning || `已打开 ${result.opened} 个网页。`);
    return true;
  } catch (error) {
    report(error.message, true);
    return false;
  }
}

async function copy(selectedScope) {
  try { await copyContent(data, selectedScope); report("已复制，可粘贴链接、来源和格式。"); }
  catch (error) { report(`复制失败：${error.message}`, true); }
}

function selectAll() {
  selectedIds = new Set((currentCollection()?.items ?? data.collections).map((entry) => entry.id));
  selectionChanged();
}

function finishConfirm(accepted) {
  const resolve = confirmResolver;
  confirmResolver = null;
  if (confirmDialog.open) confirmDialog.close();
  resolve?.(accepted);
}

function confirmAction(heading, message, okLabel = "删除") {
  if (confirmResolver) finishConfirm(false);
  $("#confirm-heading").textContent = heading;
  $("#confirm-message").textContent = message;
  $("#confirm-ok").textContent = okLabel;
  return new Promise((resolve) => {
    confirmResolver = resolve;
    confirmDialog.showModal();
    $("#confirm-ok").focus();
  });
}

$("#confirm-form").addEventListener("submit", (event) => {
  event.preventDefault();
  finishConfirm(true);
});
$("#confirm-cancel").addEventListener("click", () => finishConfirm(false));
confirmDialog.addEventListener("cancel", (event) => {
  event.preventDefault();
  finishConfirm(false);
});

async function removeScope(selectedScope) {
  if (selectedScope.collectionId) {
    const itemIds = selectedScope.itemIds || [];
    if (!itemIds.length) return null;
    if (itemIds.length >= 2) {
      const confirmed = await confirmAction(
        "删除所选条目",
        `确定要删除已选择的 ${itemIds.length} 个条目吗？不再使用的本地图片也会一并清理，且无法撤销。`,
        "删除",
      );
      if (!confirmed) return null;
    }
    return mutate("item.delete", { collectionId: selectedScope.collectionId, itemIds });
  }
  const collectionIds = selectedScope.collectionIds || [];
  if (!collectionIds.length) return null;
  let heading = "删除集锦";
  let message;
  if (collectionIds.length === 1) {
    const target = data?.collections.find((entry) => entry.id === collectionIds[0]);
    message = target
      ? `确定要删除集锦「${target.name}」吗？其中的 ${target.items.length} 个条目和关联本地图片也会一并删除，且无法撤销。`
      : "确定要删除所选集锦吗？其中的内容和关联本地图片也会一并删除，且无法撤销。";
  } else {
    heading = "删除所选集锦";
    message = `确定要删除已选择的 ${collectionIds.length} 个集锦吗？其中的所有条目和关联本地图片也会一并删除，且无法撤销。`;
  }
  const confirmed = await confirmAction(heading, message, "删除");
  if (!confirmed) return null;
  return mutate("collection.delete", { collectionIds });
}

function deleteAnnotation(collectionId, itemId) {
  return mutate("item.update", { collectionId, itemId, patch: { annotation: null } }, "已删除附注。");
}

function closeMenu() { menu.hidden = true; menu.replaceChildren(); }
function showMenu(actions, anchor) {
  closeMenu();
  for (const action of actions) {
    if (action === null) { menu.append(el("hr")); continue; }
    if (action.caption) { menu.append(el("div", "menu-caption", action.caption)); continue; }
    const button = el("button", action.danger ? "danger" : "", action.label);
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.addEventListener("click", () => { closeMenu(); Promise.resolve(action.run()).catch((error) => report(error.message, true)); });
    menu.append(button);
  }
  menu.hidden = false;
  const width = menu.getBoundingClientRect().width;
  menu.style.left = `${Math.max(8, Math.min(anchor.left, innerWidth - width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(anchor.bottom, innerHeight - menu.getBoundingClientRect().height - 8))}px`;
  menu.querySelector("button")?.focus();
}

function collectionActions(collection) {
  return [
    { label: "打开集锦", run: () => openCollection(collection.id) },
    { label: "在当前窗口打开全部", run: () => openLinks({ collectionId: collection.id }, "currentWindow") },
    { label: "在新窗口打开全部", run: () => openLinks({ collectionId: collection.id }, "newWindow") },
    { label: "复制全部", run: () => copy({ collectionId: collection.id }) },
    { label: "重命名", run: () => showName({ type: "renameCollection", id: collection.id }, "重命名集锦", collection.name) },
    { label: "选择", run: () => toggleSelection(collection.id) },
    { label: "删除", danger: true, run: () => removeScope({ collectionIds: [collection.id] }) },
  ];
}

function itemActions(collection, item) {
  const selectedScope = { collectionId: collection.id, itemIds: [item.id] };
  return [
    ...(item.type === "note" ? [{ label: "编辑笔记", run: () => editNote(item) }] : [{ label: "打开", run: () => openLinks(selectedScope, "currentWindow") }]),
    { label: "复制", run: () => copy(selectedScope) },
    { label: "编辑标题", run: () => showName({ type: "renameItem", collectionId: collection.id, id: item.id }, "编辑标题", item.title) },
    { label: item.annotation ? "编辑附注" : "添加附注", run: () => editNote(item, true) },
    ...(item.annotation ? [{ label: "删除附注", danger: true, run: () => deleteAnnotation(collection.id, item.id) }] : []),
    { label: "选择", run: () => toggleSelection(item.id) },
    { label: "删除", danger: true, run: () => removeScope(selectedScope) },
  ];
}

function moreActions() {
  const collection = currentCollection();
  const mode = collection?.sort || data?.collectionSort || "manual";
  const actions = data ? [{ label: "全选", run: selectAll }] : [];
  if (collection) actions.push(
    { label: "复制全部", run: () => copy(scope()) },
    { label: "在新窗口打开全部", run: () => openLinks(scope(), "newWindow") },
    { label: "重命名集锦", run: () => showName({ type: "renameCollection", id: collection.id }, "重命名集锦", collection.name) },
    { label: "删除集锦", danger: true, run: () => removeScope({ collectionIds: [collection.id] }) },
  );
  if (data) actions.push(
    { label: "将当前窗口标签页保存为集锦", run: () => showName({ type: "tabs" }, "保存当前窗口的标签页", "标签页集锦") },
    null, { caption: "排序" },
    ...[["name", "按名称排序"], ["created", "按创建时间排序"], ["used", "按最近使用排序"], ["manual", "取消排序"]].map(([value, label]) => ({
      label: `${mode === value ? "✓ " : ""}${label}`, run: () => mutate(collection ? "items.sort" : "collections.sort", { collectionId: collection?.id, mode: value }),
    })),
  );
  actions.push(null, { caption: "外观" }, ...[["system", "跟随系统"], ["light", "浅色"], ["dark", "深色"]].map(([theme, label]) => ({
    label: `${preferences.theme === theme ? "✓ " : ""}${label}`,
    run: async () => {
      await setPreference({ theme });
      document.documentElement.dataset.theme = theme;
    },
  })), null,
  { label: "数据文件夹", run: () => chrome.runtime.openOptionsPage() },
  { label: "刷新", run: refresh },
  { label: `快捷键设置${shortcut ? `（${shortcut}）` : "（未分配）"}`, run: () => chrome.tabs.create({ url: "edge://extensions/shortcuts" }) });
  return actions;
}

function syncPendingDestination() {
  const usingExisting = nameAction?.type === "pending" && Boolean($("#destination").value);
  $("#name-input").hidden = usingExisting;
  $("#name-label").hidden = usingExisting;
  $("#name-input").required = !usingExisting;
}

function showName(action, heading, initial) {
  nameAction = action;
  $("#name-heading").textContent = heading;
  $("#name-input").value = initial;
  $("#name-status").textContent = "";
  const submitButton = $("#name-form button[type=submit]");
  if (submitButton) submitButton.disabled = false;
  const pending = action.type === "pending";
  $("#destination").hidden = !pending;
  $("#destination-label").hidden = !pending;
  if (pending) {
    $("#destination").replaceChildren();
    const option = el("option", "", "新建集锦"); option.value = ""; $("#destination").append(option);
    for (const collection of data.collections) {
      const entry = el("option", "", collection.name);
      entry.value = collection.id;
      $("#destination").append(entry);
    }
    $("#destination").value = "";
  }
  syncPendingDestination();
  nameDialog.showModal();
  if (!$("#name-input").hidden) {
    $("#name-input").focus();
    $("#name-input").select();
  } else {
    $("#destination").focus();
  }
}

$("#name-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const name = $("#name-input").value.trim();
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    let result;
    if (nameAction.type === "renameCollection") result = await mutate("collection.rename", { collectionId: nameAction.id, name });
    else if (nameAction.type === "renameItem") result = await mutate("item.update", { collectionId: nameAction.collectionId, itemId: nameAction.id, patch: { title: name } });
    else if (nameAction.type === "tabs") result = await mutate("capture.allTabs", { name });
    else if (nameAction.type === "pending") result = await mutate("capture.commitPending", $("#destination").value ? { collectionId: $("#destination").value } : { name });
    else result = await mutate("collection.create", { name });
    if (result) {
      nameDialog.close();
      if (["create", "tabs", "pending"].includes(nameAction.type)) {
        currentId = result.collectionId || result.data.collections.at(-1).id;
        selectedIds.clear();
        render(result);
        content.scrollTop = 0;
        await setPreference({ lastCollectionId: currentId }).catch((error) => report(error.message, true));
      }
    } else {
      $("#name-status").textContent = status.textContent;
    }
  } catch (error) {
    const message = error?.message || "操作未完成，请重试。";
    $("#name-status").textContent = message;
    report(message, true);
  } finally {
    button.disabled = false;
  }
});
$("#destination").addEventListener("change", () => {
  syncPendingDestination();
  if (!$("#name-input").hidden) $("#name-input").focus();
});
$("#name-cancel").addEventListener("click", () => { nameDialog.close(); if (nameAction?.type === "pending") rpc("capture.cancel"); });
nameDialog.addEventListener("cancel", () => { if (nameAction?.type === "pending") rpc("capture.cancel"); });

function syncHeadingLevel(node) {
  let current = node?.nodeType === Node.TEXT_NODE ? node.parentElement : node;
  let level = "p";
  while (current && current !== editor) {
    if (["H1", "H2", "H3"].includes(current.tagName)) {
      level = current.tagName.toLowerCase();
      break;
    }
    current = current.parentElement;
  }
  $("#note-heading-level").value = level;
}

function editNote(item, annotation = false) {
  const hasAnnotation = Boolean(annotation && item?.annotation);
  noteAction = { itemId: item?.id, collectionId: currentId, annotation, hasAnnotation };
  const note = annotation ? item.annotation || { text: "" } : item || { text: "" };
  $("#note-heading").textContent = annotation ? "卡片附注" : item ? "编辑笔记" : "添加笔记";
  $("#note-title").value = annotation ? "" : item?.title || "笔记";
  $("#note-title").hidden = annotation;
  $("#note-title-label").hidden = annotation;
  $("#note-title").required = !annotation;
  $("#note-save").disabled = false;
  $("#note-delete-annotation").hidden = !hasAnnotation;
  $("#note-delete-annotation").disabled = false;
  $("#note-heading-level").value = "p";
  editor.innerHTML = noteHtml(note);
  noteBackground = note.background || NOTE_COLORS[0];
  paintNote();
  $("#note-status").textContent = "";
  savedRange = null;
  noteDialog.showModal();
  editor.focus();
}

function paintNote() {
  editor.style.backgroundColor = noteBackground;
  for (const button of $("#note-colors").children) button.setAttribute("aria-pressed", String(button.dataset.color === noteBackground));
}
for (const [index, color] of NOTE_COLORS.entries()) {
  const button = el("button");
  button.type = "button";
  button.dataset.color = color;
  button.style.backgroundColor = color;
  button.setAttribute("aria-label", ["黄色", "粉色", "绿色", "蓝色", "紫色", "白色"][index]);
  button.addEventListener("click", () => { noteBackground = color; paintNote(); });
  $("#note-colors").append(button);
}

document.addEventListener("selectionchange", () => {
  if (!noteDialog.open) return;
  const selection = window.getSelection();
  if (selection?.rangeCount && editor.contains(selection.anchorNode)) {
    savedRange = selection.getRangeAt(0).cloneRange();
    syncHeadingLevel(selection.anchorNode);
  }
});
function format(command, value) {
  editor.focus();
  if (savedRange) { const selection = window.getSelection(); selection.removeAllRanges(); selection.addRange(savedRange); }
  document.execCommand(command, false, value);
  const selection = window.getSelection();
  if (selection?.rangeCount && editor.contains(selection.anchorNode)) {
    savedRange = selection.getRangeAt(0).cloneRange();
    syncHeadingLevel(selection.anchorNode);
  }
}
for (const button of document.querySelectorAll("[data-command]")) {
  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", () => format(button.dataset.command));
}
$("#note-heading-level").addEventListener("change", (event) => format("formatBlock", event.target.value));
editor.addEventListener("paste", (event) => {
  event.preventDefault();
  const html = event.clipboardData.getData("text/html");
  if (html) document.execCommand("insertHTML", false, sanitizeRichHtml(html));
  else document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
});
$("#note-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const html = sanitizeRichHtml(editor.innerHTML);
  const text = editor.innerText;
  if (!text.trim()) { $("#note-status").textContent = "请填写笔记内容。"; return; }
  const note = { text, html, background: noteBackground };
  const button = $("#note-save");
  const deleteButton = $("#note-delete-annotation");
  button.disabled = true;
  deleteButton.disabled = true;
  try {
    let result;
    if (noteAction.annotation) result = await mutate("item.update", { collectionId: noteAction.collectionId, itemId: noteAction.itemId, patch: { annotation: note } });
    else if (noteAction.itemId) result = await mutate("item.update", { collectionId: noteAction.collectionId, itemId: noteAction.itemId, patch: { ...note, title: $("#note-title").value } });
    else result = await mutate("item.add", { collectionId: noteAction.collectionId, item: { type: "note", title: $("#note-title").value, ...note } });
    if (result) noteDialog.close();
    else $("#note-status").textContent = status.textContent;
  } catch (error) {
    const message = error?.message || "保存失败，请重试。";
    $("#note-status").textContent = message;
    report(message, true);
  } finally {
    button.disabled = false;
    deleteButton.disabled = false;
  }
});
$("#note-delete-annotation").addEventListener("click", async () => {
  if (!noteAction?.annotation || !noteAction.hasAnnotation) return;
  const saveButton = $("#note-save");
  const deleteButton = $("#note-delete-annotation");
  saveButton.disabled = true;
  deleteButton.disabled = true;
  try {
    const result = await deleteAnnotation(noteAction.collectionId, noteAction.itemId);
    if (result) noteDialog.close();
    else $("#note-status").textContent = status.textContent;
  } catch (error) {
    const message = error?.message || "删除附注失败，请重试。";
    $("#note-status").textContent = message;
    report(message, true);
  } finally {
    saveButton.disabled = false;
    deleteButton.disabled = false;
  }
});
$("#note-cancel").addEventListener("click", () => noteDialog.close());

$("#new-collection").addEventListener("click", () => showName({ type: "create" }, "新建集锦", ""));
$("#add-current").addEventListener("click", () => mutate("capture.current", { collectionId: currentId }));
$("#add-note").addEventListener("click", () => editNote());
moreButton.addEventListener("click", () => showMenu(moreActions(), moreButton.getBoundingClientRect()));
setupButton.addEventListener("click", () => runDirectoryAction(primaryDirectoryAction));
secondaryDirectoryButton.addEventListener("click", () => runDirectoryAction(secondaryDirectoryAction));
$("#back").addEventListener("click", async () => {
  currentId = null;
  selectedIds.clear();
  if (data) render({ data, preferences, directory: lastDirectory });
  content.scrollTop = 0;
  await setPreference({ lastCollectionId: null }).catch((error) => report(error.message, true));
});
$("#cancel-selection").addEventListener("click", () => { selectedIds.clear(); selectionChanged(); });
$("#copy-selected").addEventListener("click", () => copy(scope(true)));
$("#delete-selected").addEventListener("click", () => removeScope(scope(true)));
pinButton.addEventListener("click", async () => {
  try {
    const currentWindow = await chrome.windows.getCurrent();
    if (!preferences.pinned) await chrome.sidePanel.open({ windowId: currentWindow.id });
    await setPreference({ pinned: !preferences.pinned });
    pinButton.setAttribute("aria-pressed", String(Boolean(preferences.pinned)));
    const pinLabel = preferences.pinned ? "取消固定" : "固定到侧栏";
    pinButton.setAttribute("aria-label", pinLabel);
    pinButton.title = pinLabel;
    if (isPopup && preferences.pinned) window.close();
    else if (isPanel && !preferences.pinned && chrome.sidePanel.close) await chrome.sidePanel.close({ windowId: currentWindow.id });
  } catch (error) { report(`固定状态未完成：${error.message}`, true); }
});
closeButton.addEventListener("click", async () => {
  if (!isPanel) { window.close(); return; }
  try {
    if (!chrome.sidePanel.close) { report("请使用 Edge 侧栏顶部的关闭按钮。"); return; }
    const currentWindow = await chrome.windows.getCurrent();
    await chrome.sidePanel.close({ windowId: currentWindow.id });
  } catch (error) { report(error.message, true); }
});

// Fallback drop zone across full scrollable content height:
// - List view whitespace moves dragged collection to the end (beforeId: null).
// - Detail view whitespace / empty state appends internal item or external drop (beforeId: null).
acceptDrop(content, "content", () => currentId, null);

document.addEventListener("click", (event) => { if (!menu.contains(event.target) && !event.target.closest("#more,.row-more")) closeMenu(); });
document.addEventListener("keydown", (event) => {
  if (nameDialog.open || noteDialog.open || confirmDialog.open) return;
  if (event.target.closest("input,textarea,select,[contenteditable]")) return;
  if (event.key === "Escape") { closeMenu(); selectedIds.clear(); selectionChanged(); return; }
  const row = event.target.closest("[data-roving]");
  // Nested buttons and checkboxes keep their native keyboard activation.
  if (event.target === row && event.key === " ") { event.preventDefault(); toggleSelection(row.dataset.id); }
  if (event.target === row && event.key === "Enter") { event.preventDefault(); row.click(); }
  if ((row || event.target.closest('#menu [role="menuitem"]')) && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
    const rows = [...document.querySelectorAll(menu.hidden ? "[data-roving]" : '#menu [role="menuitem"]')].filter((element) => element.getClientRects().length);
    const index = rows.indexOf(document.activeElement);
    rows[(index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length]?.focus();
    event.preventDefault();
  }
  if (row && event.key === "F10" && event.shiftKey) { event.preventDefault(); row.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: row.getBoundingClientRect().left, clientY: row.getBoundingClientRect().top })); }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a" && data) { event.preventDefault(); selectAll(); }
  if (event.key === "Delete" && selectedIds.size) removeScope(scope(true));
});
chrome.runtime.onMessage.addListener((message) => {
  if (message?.channel === "edge-collections" && message.type === "state.changed" && !inFlight) refresh();
});
rpc("commands.get").then((commands) => { shortcut = commands.find((command) => command.name === "_execute_action")?.shortcut || ""; }).catch(() => {});
refresh();
