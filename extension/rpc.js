const DEFAULT_TIMEOUT_MS = 20_000;
const BATCH_TIMEOUT_MS = 60_000;

export async function rpc(type, payload = {}, options = {}) {
  const defaultTimeout = type === "capture.allTabs" ? BATCH_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
  const timeoutMs = typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : defaultTimeout;

  let timer;
  let response;
  try {
    const requestPromise = Promise.resolve(
      chrome.runtime.sendMessage({ channel: "edge-collections", type, ...payload }),
    );
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        const error = new Error("操作超时，请检查数据文件夹或网络后重试。");
        error.code = "timeout";
        reject(error);
      }, timeoutMs);
    });
    response = await Promise.race([requestPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }

  if (!response?.ok) {
    const error = new Error(response?.error?.message ?? "后台未返回结果，请重新打开扩展。");
    error.code = response?.error?.code ?? "worker_unavailable";
    throw error;
  }
  return response.result;
}
