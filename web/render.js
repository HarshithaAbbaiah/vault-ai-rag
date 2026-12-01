// Safe Markdown rendering of model answers, with [n] citations linked to their sources.
import { marked } from "marked";
import DOMPurify from "dompurify";
import { normalizeCitations } from "./rag.js";

marked.setOptions({ gfm: true, breaks: true });

DOMPurify.addHook("afterSanitizeAttributes", (node) => {
  if (node.tagName === "A" && node.getAttribute("href") && !node.getAttribute("href").startsWith("#")) {
    node.setAttribute("target", "_blank");
    node.setAttribute("rel", "noopener noreferrer");
  }
});

const CITATION = /\[(\d+(?:\s*,\s*\d+)*)\]/g;

/** Replace [n] / [n, m] in text nodes (outside code) with links to #source-n. */
function linkCitations(root, maxSource) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.parentElement.closest("code, pre, a") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
  });
  const nodes = [];
  while (walker.nextNode()) if (/\[\d/.test(walker.currentNode.data)) nodes.push(walker.currentNode);

  for (const node of nodes) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of node.data.matchAll(CITATION)) {
      const nums = m[1].split(",").map((s) => Number(s.trim()));
      if (!nums.every((n) => n >= 1 && n <= maxSource)) continue;
      frag.append(node.data.slice(last, m.index));
      nums.forEach((n) => {
        const a = document.createElement("a");
        a.href = `#source-${n}`;
        a.className = "cite";
        a.textContent = `[${n}]`;
        a.dataset.source = String(n);
        frag.append(a);
      });
      last = m.index + m[0].length;
    }
    frag.append(node.data.slice(last));
    node.replaceWith(frag);
  }
}

/** Render answer Markdown into `el` safely. */
export function renderAnswer(el, markdown, maxSource) {
  el.innerHTML = DOMPurify.sanitize(marked.parse(normalizeCitations(markdown)), {
    USE_PROFILES: { html: true },
    // Answers are text: no images (could beacon), media, forms or embedded content.
    FORBID_TAGS: ["img", "picture", "video", "audio", "source", "iframe", "form", "input", "button", "style"],
  });
  linkCitations(el, maxSource);
}
