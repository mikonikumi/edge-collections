import { directoryPermission, getDirectoryHandle, getPreferences, readCollectionFile, rememberDirectoryHandle } from "./storage.js";
import { rpc } from "./rpc.js";

const status = document.querySelector("#status");
const directoryName = document.querySelector("#directory-name");
const choose = document.querySelector("#choose");
const reconnect = document.querySelector("#reconnect");
const initialize = document.querySelector("#initialize");
const refreshButton = document.querySelector("#refresh");
let handle = null;
let currentStatus = "unselected";
let busy = false;

function report(message, error = false) {
  status.textContent = message;
  status.classList.toggle("error", error);
}

function formatError(error) {
  if (!error) return "操作未完成，请检查所选文件夹后重试。";
  if ((error.name === "CollectionError" || error.code) && error.message) return error.message;
  if (error.name === "TypeMismatchError") return "所选文件夹中存在与 collections.json 同名的子文件夹，请更换文件夹或先移走该子文件夹。";
  if (error.name === "NotFoundError") return "找不到所选文件夹或数据文件，可能已被移动、删除或磁盘未就绪，请重新选择文件夹。";
  if (error.name === "InvalidStateError") return "文件夹句柄状态已失效，请重新选择数据文件夹。";
  if (error.name === "NotAllowedError" || error.name === "SecurityError") return "未取得文件夹读写权限，请重新授权或更换文件夹。";
  return error.message || "操作未完成，请检查所选文件夹后重试。";
}

function syncButtons() {
  choose.disabled = busy;
  reconnect.disabled = busy || !handle || currentStatus !== "permission_required";
  initialize.disabled = busy;
  refreshButton.disabled = busy;
}

function showState(result) {
  if (result?.preferences?.theme) {
    document.documentElement.dataset.theme = result.preferences.theme;
  }
  const directory = result?.directory ?? {};
  currentStatus = directory.status || "unselected";
  const displayName = directory.name || handle?.name || "";
  directoryName.textContent = displayName ? `文件夹：${displayName}` : "尚未连接文件夹";
  initialize.hidden = currentStatus !== "missing_file";
  syncButtons();
  const messages = {
    unselected: "请先选择非 C 盘的数据文件夹。",
    permission_required: "需要重新授权这个文件夹。",
    missing_file: "这个文件夹还没有集锦文件。点击“建立集锦文件”开始使用。",
  };
  report(currentStatus === "ready"
    ? `已连接，读取到 ${result.data.collections.length} 个集锦。`
    : (messages[currentStatus] || "请检查数据文件夹状态。"));
}

async function refresh() {
  if (busy) return;
  try {
    handle = await getDirectoryHandle();
    directoryName.textContent = handle?.name ? `文件夹：${handle.name}` : "尚未连接文件夹";
    const result = await rpc("state.get");
    if (busy) return;
    showState(result);
  } catch (error) {
    if (handle?.name) directoryName.textContent = `文件夹：${handle.name}`;
    try {
      const prefs = await getPreferences();
      if (prefs?.theme) document.documentElement.dataset.theme = prefs.theme;
    } catch { /* Keep default theme when metadata is unavailable. */ }
    let permission = null;
    if (handle) {
      try { permission = await directoryPermission(handle); } catch { permission = null; }
    }
    currentStatus = (handle && (error?.code === "permission_required" || (permission && permission !== "granted")))
      ? "permission_required"
      : "error";
    initialize.hidden = true;
    syncButtons();
    report(formatError(error), true);
  }
}

choose.addEventListener("click", async () => {
  if (busy) return;
  if (typeof window.showDirectoryPicker !== "function") {
    report("当前 Edge 无法在此页面选择数据文件夹，目录存储能力未通过验证。", true);
    return;
  }
  busy = true;
  syncButtons();
  try {
    // Picker starts directly in the click handler, before any asynchronous work.
    const selected = await window.showDirectoryPicker({ id: "edge-collections", mode: "readwrite" });
    if (await directoryPermission(selected) !== "granted") throw new Error("未取得文件夹读写权限。");
    await readCollectionFile(selected); // Refuse an unknown existing file or subdirectory before remembering this handle.
    await rememberDirectoryHandle(selected);
    handle = selected;
    showState(await rpc("directory.initialize"));
  } catch (error) {
    if (error?.name === "AbortError") report("已取消选择，原文件夹保持不变。");
    else report(formatError(error), true);
  } finally {
    busy = false;
    syncButtons();
  }
});

reconnect.addEventListener("click", async () => {
  if (busy || !handle || currentStatus !== "permission_required") return;
  busy = true;
  syncButtons();
  try {
    // Handle was loaded before the click; requesting permission retains the user gesture.
    const permission = await handle.requestPermission({ mode: "readwrite" });
    if (permission !== "granted") throw new Error("未取得授权，集锦内容没有保存。");
    showState(await rpc("directory.sync"));
  } catch (error) {
    report(formatError(error), true);
  } finally {
    busy = false;
    syncButtons();
  }
});

initialize.addEventListener("click", async () => {
  if (busy) return;
  busy = true;
  syncButtons();
  report("正在建立集锦文件…");
  try {
    showState(await rpc("directory.initialize"));
  } catch (error) {
    report(formatError(error), true);
  } finally {
    busy = false;
    syncButtons();
  }
});

refreshButton.addEventListener("click", refresh);

if (typeof chrome !== "undefined" && chrome.runtime?.onMessage) {
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.channel === "edge-collections" && message.type === "state.changed" && !busy) refresh();
  });
}

refresh();
