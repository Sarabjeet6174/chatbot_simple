/**
 * A small markdown formatter for model replies.
 *
 * This is not a full markdown parser. It covers what a chat model usually
 * writes: paragraphs, # headings, lists, quotes, fenced code, `inline code`,
 * **bold**, *italic*, and http(s) links.
 *
 * Safety rule: escape the text first, then add only the tags this file creates.
 * Model output is untrusted. If we inserted it into the page as raw HTML, a
 * reply containing <script> could run in the browser.
 */

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderMarkdown(source) {
  const text = String(source ?? "").replaceAll("\r\n", "\n");
  if (!text.trim()) return "";

  // Pull fenced code blocks out before any other formatting. Their contents
  // must stay literal, including characters like <, *, and #.
  const fences = [];
  const withoutFences = text.replace(/```([^\n]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const name = (lang.trim().split(/\s+/)[0] || "code").slice(0, 20);
    fences.push({ lang: name, code: code.replace(/\n$/, "") });
    return `\n\n\u0000F${fences.length - 1}\u0000\n\n`;
  });

  return withoutFences
    .split(/\n{2,}/)
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => renderBlock(block, fences))
    .join("");
}

function renderBlock(block, fences) {
  const fence = /^\u0000F(\d+)\u0000$/.exec(block);
  if (fence) return fenceHtml(fences[Number(fence[1])]);

  const lines = block.split("\n");

  if (lines.length === 1) {
    const heading = /^(#{1,3})\s+(.+)$/.exec(lines[0]);
    if (heading) {
      const level = heading[1].length + 2;
      return `<h${level}>${inline(heading[2])}</h${level}>`;
    }
  }

  if (lines.every((line) => /^\s*[-*]\s+/.test(line))) {
    const items = lines.map((line) => `<li>${inline(line.replace(/^\s*[-*]\s+/, ""))}</li>`);
    return `<ul>${items.join("")}</ul>`;
  }

  if (lines.every((line) => /^\s*\d+\.\s+/.test(line))) {
    const items = lines.map((line) => `<li>${inline(line.replace(/^\s*\d+\.\s+/, ""))}</li>`);
    return `<ol>${items.join("")}</ol>`;
  }

  if (lines.every((line) => /^>\s?/.test(line))) {
    const quote = lines.map((line) => line.replace(/^>\s?/, "")).join("\n");
    return `<blockquote>${inline(quote).replaceAll("\n", "<br>")}</blockquote>`;
  }

  return `<p>${inline(block).replaceAll("\n", "<br>")}</p>`;
}

function fenceHtml(fence) {
  const label = escapeHtml(fence?.lang || "code");
  const code = escapeHtml(fence?.code || "");
  return (
    `<pre class="codeblock">` +
    `<div class="codeblock-bar"><span>${label}</span>` +
    `<button type="button" data-action="copy-code">Copy</button></div>` +
    `<code>${code}</code></pre>`
  );
}

// Markers like \u0000 0 \u0000 hold inline code aside so bold and italic
// do not rewrite characters inside `backticks`.
function inline(raw) {
  const codes = [];
  const parked = raw.replace(/`([^`]+)`/g, (_, code) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });

  let html = escapeHtml(parked);
  html = html.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
  );
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/(^|[\s(])\*([^*\n]+)\*/g, "$1<em>$2</em>");
  html = html.replace(/\u0000(\d+)\u0000/g, (_, index) => {
    return `<code>${escapeHtml(codes[Number(index)])}</code>`;
  });
  return html;
}
