import { CollectionError, sourceUrl } from "./model.js";

export function isCollectableUrl(url) {
  return typeof url === "string" && /^https?:\/\//i.test(url)
    && !/^https:\/\/(?:microsoftedge\.microsoft\.com\/addons|chromewebstore\.google\.com|chrome\.google\.com\/webstore)(?:\/|$)/i.test(url);
}

// Runs in the user-selected tab. Keep this function self-contained for executeScript.
export function readPageMetadata() {
  const meta = (name) => document.querySelector(`meta[property="${name}"],meta[name="${name}"]`)?.content;
  const absolute = (value) => {
    if (typeof value !== "string" || !value.trim()) return null;
    try { const url = new URL(value, location.href); return /^https?:$/.test(url.protocol) ? url.href : null; }
    catch { return null; }
  };
  let product;
  const visit = (value) => {
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    if ([].concat(value["@type"] ?? []).includes("Product")) {
      const offer = [].concat(value.offers ?? [])[0];
      const rating = value.aggregateRating;
      const fields = {
        price: offer?.price ?? offer?.lowPrice, currency: offer?.priceCurrency,
        rating: rating?.ratingValue, ratingCount: rating?.ratingCount ?? rating?.reviewCount,
      };
      product = Object.fromEntries(Object.entries(fields).filter(([, entry]) => ["string", "number"].includes(typeof entry)).map(([key, entry]) => [key, String(entry)]));
      if (!Object.keys(product).length) product = undefined;
    }
    if (value["@graph"]) visit(value["@graph"]);
  };
  for (const element of document.querySelectorAll('script[type="application/ld+json"]') ?? []) {
    try { visit(JSON.parse(element.textContent)); } catch { /* Invalid website metadata is not a product claim. */ }
  }
  if (!product && meta("product:price:amount")) {
    product = { price: meta("product:price:amount") };
    if (meta("product:price:currency")) product.currency = meta("product:price:currency");
  }
  const preferredIcons = [];
  const remainingIcons = [];
  for (const link of document.querySelectorAll('link[rel~="icon"]') ?? []) {
    const url = absolute(link.href || link.getAttribute?.("href"));
    if (!url) continue;
    const type = (link.type || link.getAttribute?.("type") || "").split(";")[0].trim().toLowerCase();
    const pathname = new URL(url).pathname.toLowerCase();
    if (type === "image/png" || type === "image/webp" || /\.(png|webp)$/.test(pathname)) {
      preferredIcons.push(url);
    } else {
      remainingIcons.push(url);
    }
  }
  const appleIcons = [];
  for (const link of document.querySelectorAll('link[rel="apple-touch-icon"],link[rel="apple-touch-icon-precomposed"]') ?? []) {
    const url = absolute(link.href || link.getAttribute?.("href"));
    if (url) appleIcons.push(url);
  }
  const faviconUrls = [...new Set([...preferredIcons, ...appleIcons, ...remainingIcons])];
  return {
    type: "page", title: meta("og:title") || document.title || location.hostname,
    sourceUrl: location.href, previewUrl: absolute(meta("og:image") || meta("twitter:image")),
    faviconUrl: faviconUrls[0] || null, faviconUrls, product,
  };
}

export async function captureTab(tab) {
  if (!tab || !isCollectableUrl(tab.url)) {
    throw new CollectionError("restricted_page", "此页面不能收集。请打开普通 HTTP 或 HTTPS 网页。");
  }
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: readPageMetadata });
    if (!result?.result) throw new Error("Page metadata unavailable");
    return normalizeCapture(result.result);
  } catch (error) {
    if (error instanceof CollectionError) throw error;
    throw new CollectionError("capture_failed", "无法读取此网页，请检查扩展的网站访问权限。", { cause: error });
  }
}

export function normalizeCapture(input) {
  if (!input || !["page", "image", "quote"].includes(input.type)) {
    throw new CollectionError("invalid_capture", "无法识别拖入或收集的内容。");
  }
  const url = sourceUrl(input.sourceUrl);
  if (!isCollectableUrl(url)) throw new CollectionError("restricted_page", "浏览器或扩展商店页面不支持收集。");
  const result = { type: input.type, title: String(input.title || new URL(url).hostname), sourceUrl: url };
  if (input.type === "quote") {
    if (typeof input.text !== "string" || !input.text.trim()) throw new CollectionError("empty_selection", "没有取得选中文字。");
    result.text = input.text;
  }
  if (input.type === "image") result.imageUrl = sourceUrl(input.imageUrl);
  if (input.previewUrl) result.previewUrl = sourceUrl(input.previewUrl);
  const favicons = [];
  if (Array.isArray(input.faviconUrls)) {
    for (const candidate of input.faviconUrls) {
      if (candidate) favicons.push(sourceUrl(candidate));
    }
  }
  const primaryFavicon = input.faviconUrl ? sourceUrl(input.faviconUrl) : null;
  if (primaryFavicon && !favicons.includes(primaryFavicon)) favicons.unshift(primaryFavicon);
  const uniqueFavicons = [...new Set(favicons)];
  if (uniqueFavicons.length) {
    result.faviconUrls = uniqueFavicons;
    result.faviconUrl = primaryFavicon || uniqueFavicons[0];
  }
  if (input.type === "page" && input.product && typeof input.product === "object") {
    result.product = Object.fromEntries(["price", "currency", "rating", "ratingCount"]
      .filter((key) => ["string", "number"].includes(typeof input.product[key]))
      .map((key) => [key, String(input.product[key])]));
  }
  return result;
}

export async function captureContext(info, tab) {
  const pageUrl = info.frameUrl || info.pageUrl || tab?.url;
  if (!isCollectableUrl(pageUrl)) throw new CollectionError("restricted_page", "此页面不支持收集。");
  if (info.selectionText) return normalizeCapture({ type: "quote", title: tab?.title, sourceUrl: pageUrl, text: info.selectionText });
  if (info.mediaType === "image" && info.srcUrl) {
    return normalizeCapture({ type: "image", title: tab?.title || "图片", sourceUrl: pageUrl, imageUrl: info.srcUrl });
  }
  if (info.linkUrl) return normalizeCapture({ type: "page", title: info.linkText || info.linkUrl, sourceUrl: info.linkUrl });
  return captureTab(tab);
}

function validFallbackUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : null;
  } catch {
    return null;
  }
}

function resolveDroppedUrl(raw, fallbackBase) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new CollectionError("invalid_capture", "无法解析拖入内容的链接地址。");
  }
  const trimmed = raw.trim();
  try {
    const absolute = new URL(trimmed);
    if (["http:", "https:"].includes(absolute.protocol)) return absolute.href;
    throw new CollectionError("invalid_capture", "拖入的内容仅支持普通 HTTP 或 HTTPS 网页链接。");
  } catch (error) {
    if (error instanceof CollectionError) throw error;
  }
  if (!fallbackBase) {
    throw new CollectionError("invalid_capture", "当前页面不是普通网页，无法解析相对链接，请直接从网页拖入完整内容。");
  }
  try {
    const resolved = new URL(trimmed, fallbackBase);
    if (!["http:", "https:"].includes(resolved.protocol)) {
      throw new CollectionError("invalid_capture", "拖入的内容仅支持普通 HTTP 或 HTTPS 网页链接。");
    }
    return resolved.href;
  } catch (error) {
    if (error instanceof CollectionError) throw error;
    throw new CollectionError("invalid_capture", "无法解析拖入内容的链接地址。", { cause: error });
  }
}

function parseDroppedHtml(html) {
  if (!html) return null;
  if (typeof DOMParser === "function") {
    return new DOMParser().parseFromString(html, "text/html");
  }
  const imgMatch = html.match(/<img\b[^>]*\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/i);
  const altMatch = imgMatch?.[0].match(/\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
  const linkMatch = html.match(/<a\b[^>]*\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/i);
  const text = html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  return {
    body: { textContent: text },
    querySelector(selector) {
      if (selector === "img[src]" && imgMatch) {
        const src = imgMatch[1] ?? imgMatch[2] ?? imgMatch[3] ?? "";
        const alt = altMatch ? (altMatch[1] ?? altMatch[2] ?? altMatch[3] ?? "") : "";
        return { alt, getAttribute: (attr) => (attr === "src" ? src : null) };
      }
      if (selector === "a[href]" && linkMatch) {
        const href = linkMatch[1] ?? linkMatch[2] ?? linkMatch[3] ?? "";
        return { getAttribute: (attr) => (attr === "href" ? href : null) };
      }
      return null;
    },
  };
}

export function readDroppedContent(transfer, fallback = {}) {
  const safeFallback = fallback && typeof fallback === "object" ? fallback : {};
  const fallbackBase = validFallbackUrl(safeFallback.sourceUrl);
  const custom = transfer.getData("application/x-edge-collections");
  if (custom) {
    try { return normalizeCapture(JSON.parse(custom)); }
    catch (error) { if (error instanceof CollectionError) throw error; }
  }
  const html = transfer.getData("text/html") || "";
  const doc = parseDroppedHtml(html);
  const image = doc?.querySelector("img[src]");
  if (image) {
    const imageUrl = resolveDroppedUrl(image.getAttribute("src"), fallbackBase);
    if (!fallbackBase) {
      throw new CollectionError("invalid_capture", "当前页面不是普通网页，无法保存拖入图片的来源链接。");
    }
    return normalizeCapture({
      type: "image",
      title: image.alt || safeFallback.title,
      sourceUrl: fallbackBase,
      imageUrl,
    });
  }
  const uri = (transfer.getData("text/uri-list") || "").split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  const link = uri || doc?.querySelector("a[href]")?.getAttribute("href");
  if (link) {
    const resolved = resolveDroppedUrl(link, fallbackBase);
    return normalizeCapture({
      type: "page",
      title: doc?.body?.textContent?.trim() || resolved,
      sourceUrl: resolved,
    });
  }
  const text = transfer.getData("text/plain") || "";
  if (/^https?:\/\/\S+$/i.test(text.trim())) {
    return normalizeCapture({ type: "page", title: text.trim(), sourceUrl: text.trim() });
  }
  if (!fallbackBase) {
    throw new CollectionError("invalid_capture", "当前页面不是普通网页，无法确定拖入内容的来源链接。");
  }
  return normalizeCapture({ type: "quote", title: safeFallback.title, sourceUrl: fallbackBase, text });
}

export const DEFAULT_IMAGE_TIMEOUT_MS = 10_000;
export const DEFAULT_IMAGE_MAX_BYTES = 15 * 1024 * 1024;

function sniffRasterMime(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 3) return null;
  if (bytes.length >= 8
    && bytes[0] === 137 && bytes[1] === 80 && bytes[2] === 78 && bytes[3] === 71
    && bytes[4] === 13 && bytes[5] === 10 && bytes[6] === 26 && bytes[7] === 10) {
    return "image/png";
  }
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) {
    return "image/jpeg";
  }
  if (bytes.length >= 6) {
    const header = String.fromCharCode(...bytes.subarray(0, 6));
    if (header === "GIF87a" || header === "GIF89a") return "image/gif";
  }
  if (bytes.length >= 12
    && String.fromCharCode(...bytes.subarray(0, 4)) === "RIFF"
    && String.fromCharCode(...bytes.subarray(8, 12)) === "WEBP") {
    return "image/webp";
  }
  return null;
}

function createTimeoutGuard(timeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeoutError = new CollectionError("image_timeout", "图片加载超时，请检查网络后重试。");
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      controller.abort(timeoutError);
      reject(timeoutError);
    }, timeoutMs);
  });
  timeoutPromise.catch(() => {});
  return {
    signal: controller.signal,
    timeoutPromise,
    cleanup() { clearTimeout(timer); },
  };
}

async function readBoundedBytes(response, maxBytes, signal) {
  const headerLength = Number(response.headers?.get?.("content-length"));
  if (Number.isFinite(headerLength) && headerLength > maxBytes) {
    try { await response.body?.cancel?.(); } catch { /* ignore */ }
    throw new CollectionError("image_too_large", "图片体积超过 15 MB 限制，无法保存。");
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        if (signal?.aborted) throw signal.reason ?? new DOMException("Aborted", "AbortError");
        const { done, value } = await reader.read();
        if (done) break;
        const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
        total += chunk.byteLength;
        if (total > maxBytes) {
          try { await reader.cancel(); } catch { /* ignore */ }
          throw new CollectionError("image_too_large", "图片体积超过 15 MB 限制，无法保存。");
        }
        chunks.push(chunk);
      }
    } finally {
      try { reader.releaseLock(); } catch { /* ignore */ }
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > maxBytes) {
    throw new CollectionError("image_too_large", "图片体积超过 15 MB 限制，无法保存。");
  }
  return bytes;
}

async function fetchStageWorker(targetUrl, init, timeoutMs, maxBytes) {
  const guard = createTimeoutGuard(timeoutMs);
  try {
    const run = async () => {
      const response = await fetch(targetUrl, { ...init, signal: guard.signal });
      if (!response?.ok) {
        throw new CollectionError("image_fetch_failed", "图片无法取得，尚未保存这个图片条目。");
      }
      return readBoundedBytes(response, maxBytes, guard.signal);
    };
    return await Promise.race([run(), guard.timeoutPromise]);
  } catch (error) {
    if (error instanceof CollectionError) throw error;
    if (guard.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
      throw new CollectionError("image_timeout", "图片加载超时，请检查网络后重试。", { cause: error });
    }
    throw new CollectionError("image_fetch_failed", "图片无法取得，尚未保存这个图片条目。", { cause: error });
  } finally {
    guard.cleanup();
  }
}

// Runs in the originating tab via chrome.scripting.executeScript. Keep self-contained.
async function fetchImageInPage(url, timeoutMs, maxBytes) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { credentials: "include", signal: controller.signal });
    if (!response.ok) return { ok: false, code: "image_fetch_failed" };
    const headerLength = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(headerLength) && headerLength > maxBytes) {
      try { await response.body?.cancel?.(); } catch { /* ignore */ }
      return { ok: false, code: "image_too_large" };
    }
    let bytes;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
          total += chunk.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* ignore */ }
            return { ok: false, code: "image_too_large" };
          }
          chunks.push(chunk);
        }
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
    } else {
      bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > maxBytes) return { ok: false, code: "image_too_large" };
    }
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 32768) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 32768));
    }
    const mime = response.headers?.get?.("content-type")?.split(";")[0].trim().toLowerCase() || "";
    return { ok: true, base64: btoa(binary), mime };
  } catch (error) {
    if (controller.signal.aborted || error?.name === "AbortError" || error?.name === "TimeoutError") {
      return { ok: false, code: "image_timeout" };
    }
    return { ok: false, code: "image_fetch_failed" };
  } finally {
    clearTimeout(timer);
  }
}

async function fetchStageTab(targetUrl, tabId, timeoutMs, maxBytes) {
  if (typeof tabId !== "number" || typeof globalThis.chrome?.scripting?.executeScript !== "function") {
    return null;
  }
  const guard = createTimeoutGuard(timeoutMs);
  try {
    const execution = Promise.resolve(
      chrome.scripting.executeScript({
        target: { tabId },
        func: fetchImageInPage,
        args: [targetUrl, timeoutMs, maxBytes],
      }),
    );
    const results = await Promise.race([execution, guard.timeoutPromise]);
    const payload = results?.[0]?.result;
    if (!payload) return null;
    if (payload.ok === false) {
      if (payload.code === "image_too_large") {
        throw new CollectionError("image_too_large", "图片体积超过 15 MB 限制，无法保存。");
      }
      if (payload.code === "image_timeout") {
        throw new CollectionError("image_timeout", "图片加载超时，请检查网络后重试。");
      }
      return null;
    }
    let bytes = null;
    if (typeof payload.base64 === "string") {
      const binary = atob(payload.base64);
      bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    } else if (payload.bytes instanceof Uint8Array || Array.isArray(payload.bytes)) {
      bytes = new Uint8Array(payload.bytes);
    } else if (payload instanceof Uint8Array || Array.isArray(payload)) {
      bytes = new Uint8Array(payload);
    } else if (typeof Blob !== "undefined" && payload instanceof Blob) {
      bytes = new Uint8Array(await payload.arrayBuffer());
    }
    if (!bytes) return null;
    if (bytes.byteLength > maxBytes) {
      throw new CollectionError("image_too_large", "图片体积超过 15 MB 限制，无法保存。");
    }
    return bytes;
  } catch (error) {
    if (error instanceof CollectionError && ["image_too_large", "image_timeout"].includes(error.code)) {
      throw error;
    }
    return null;
  } finally {
    guard.cleanup();
  }
}

export async function fetchImageBlob(url, options = {}) {
  const targetUrl = sourceUrl(url);
  const timeoutMs = typeof options?.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_IMAGE_TIMEOUT_MS;
  const maxBytes = typeof options?.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
    ? options.maxBytes
    : DEFAULT_IMAGE_MAX_BYTES;
  const tabId = typeof options?.tabId === "number" ? options.tabId : undefined;
  const deadline = Date.now() + timeoutMs;
  const remainingMs = () => {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new CollectionError("image_timeout", "图片加载超时，请检查网络后重试。");
    return remaining;
  };

  let sawNonRaster = false;
  let lastError = null;

  const acceptRaster = (bytes) => {
    if (!bytes) return null;
    const mime = sniffRasterMime(bytes);
    if (mime) return new Blob([bytes], { type: mime });
    sawNonRaster = true;
    return null;
  };

  // Stage 1: Anonymous worker fetch (no cookies, no Referer).
  try {
    const bytes = await fetchStageWorker(
      targetUrl,
      { credentials: "omit", referrerPolicy: "no-referrer" },
      remainingMs(),
      maxBytes,
    );
    const blob = acceptRaster(bytes);
    if (blob) return blob;
  } catch (error) {
    if (error instanceof CollectionError && ["image_too_large", "image_timeout"].includes(error.code)) {
      throw error;
    }
    lastError = error;
  }

  // Stage 2: Originating tab page-context fetch (carries page Referer and session cookies).
  if (typeof tabId === "number" && typeof globalThis.chrome?.scripting?.executeScript === "function") {
    const bytes = await fetchStageTab(targetUrl, tabId, remainingMs(), maxBytes);
    const blob = acceptRaster(bytes);
    if (blob) return blob;
  }

  // Stage 3: Authenticated worker fetch (bypasses CORS via host_permissions with cookies).
  try {
    const bytes = await fetchStageWorker(
      targetUrl,
      { credentials: "include" },
      remainingMs(),
      maxBytes,
    );
    const blob = acceptRaster(bytes);
    if (blob) return blob;
  } catch (error) {
    if (error instanceof CollectionError && ["image_too_large", "image_timeout"].includes(error.code)) {
      throw error;
    }
    lastError = error;
  }

  if (sawNonRaster) {
    throw new CollectionError("unsupported_image", "图片格式无效或暂不支持，请使用 PNG、JPEG、GIF 或 WebP。");
  }
  if (lastError instanceof CollectionError) throw lastError;
  throw new CollectionError("image_fetch_failed", "图片无法取得，尚未保存这个图片条目。", { cause: lastError });
}
