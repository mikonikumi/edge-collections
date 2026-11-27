export const NOTE_COLORS = ["#fff4b8", "#f7dce6", "#dcf0df", "#dcecff", "#eee0fa", "#ffffff"];

// Own the HTML rendering/paste boundary. Stored files and pasted web HTML never execute.
export function sanitizeRichHtml(html) {
  const parsed = document.createElement("template");
  parsed.innerHTML = String(html);
  const allowed = new Set(["P", "DIV", "BR", "STRONG", "B", "EM", "I", "U", "UL", "OL", "LI", "H1", "H2", "H3"]);
  const output = document.createElement("div");
  function append(source, destination) {
    for (const child of source.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) destination.append(document.createTextNode(child.textContent));
      else if (child.nodeType === Node.ELEMENT_NODE) {
        if (["SCRIPT", "STYLE", "IFRAME", "OBJECT", "SVG", "MATH"].includes(child.tagName)) continue;
        // contentEditable/clipboard may express these marks with inline styles.
        const marks = [];
        if (child.style.fontWeight === "bold" || Number(child.style.fontWeight) >= 600) marks.push("strong");
        if (child.style.fontStyle === "italic") marks.push("em");
        if (child.style.textDecorationLine.includes("underline")) marks.push("u");
        let target = destination;
        if (allowed.has(child.tagName)) { target = document.createElement(child.tagName.toLowerCase()); destination.append(target); }
        for (const mark of marks) { const element = document.createElement(mark); target.append(element); target = element; }
        append(child, target);
      }
    }
  }
  append(parsed.content, output);
  return output.innerHTML;
}

export function noteHtml(note) {
  if (note.html !== undefined) return sanitizeRichHtml(note.html);
  const element = document.createElement("div");
  element.textContent = typeof note === "string" ? note : note.text || "";
  return element.innerHTML.replace(/\n/g, "<br>");
}
