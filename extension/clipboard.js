import { selectContent } from "./model.js";
import { noteHtml } from "./notes.js";
import { rpc } from "./rpc.js";

export async function copyContent(data, scope) {
  const groups = selectContent(data, scope);
  const output = document.createElement("div");
  const lines = [];
  for (const { collection, items } of groups) {
    const heading = document.createElement("h2");
    heading.textContent = collection.name;
    output.append(heading);
    lines.push(collection.name);
    for (const item of items) {
      const section = document.createElement("section");
      const title = document.createElement(item.type === "note" ? "strong" : "a");
      title.textContent = item.title;
      if (item.sourceUrl) title.href = item.sourceUrl;
      section.append(title);
      lines.push(item.title);
      if (item.type === "note" || item.type === "quote") {
        const body = document.createElement("div");
        if (item.type === "note") {
          body.innerHTML = noteHtml(item);
          if (item.background) body.style.backgroundColor = item.background;
        } else body.textContent = item.text;
        section.append(body);
        lines.push(item.text);
      }
      const asset = item.asset || item.previewAsset;
      if (asset) {
        const image = await rpc("asset.get", { path: asset });
        const element = document.createElement("img");
        element.src = `data:${image.mime};base64,${image.base64}`;
        element.alt = item.title;
        element.width = 320;
        section.append(element);
      }
      if (item.sourceUrl) {
        const source = document.createElement("p");
        const link = document.createElement("a");
        link.href = item.sourceUrl;
        link.textContent = item.sourceUrl;
        source.append(link);
        section.append(source);
        lines.push(item.sourceUrl);
      }
      if (item.annotation) {
        const annotation = document.createElement("div");
        annotation.innerHTML = noteHtml(item.annotation);
        if (item.annotation.background) annotation.style.backgroundColor = item.annotation.background;
        section.append(annotation);
        lines.push(typeof item.annotation === "string" ? item.annotation : item.annotation.text);
      }
      output.append(section);
      lines.push("");
    }
  }
  if (!navigator.clipboard?.write || typeof ClipboardItem === "undefined") throw new Error("当前页面不支持富内容复制，请在 Edge 扩展界面中重试。");
  await navigator.clipboard.write([new ClipboardItem({
    "text/html": new Blob([output.innerHTML], { type: "text/html" }),
    "text/plain": new Blob([lines.join("\n")], { type: "text/plain" }),
  })]);
}
