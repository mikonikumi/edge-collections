// No page content is read until the user starts a drag; no message, queue or network request.
document.addEventListener("dragstart", (event) => {
  if (!event.dataTransfer) return;
  const element = event.target instanceof Element ? event.target : event.target?.parentElement;
  const image = element?.closest("img");
  const link = element?.closest("a[href]");
  const selection = window.getSelection()?.toString();
  let content;
  if (image) content = { type: "image", title: image.alt || document.title, sourceUrl: location.href, imageUrl: image.currentSrc || image.src };
  else if (selection?.trim()) content = { type: "quote", title: document.title, sourceUrl: location.href, text: selection };
  else if (link) content = { type: "page", title: link.textContent?.trim() || link.href, sourceUrl: link.href };
  if (content) event.dataTransfer.setData("application/x-edge-collections", JSON.stringify(content));
}, true);
