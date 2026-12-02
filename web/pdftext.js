// Turning pdf.js text content into clean page text. Pure functions, unit tested.

/**
 * Join pdf.js text items into text, inserting spaces and line breaks from glyph positions.
 * Some PDFs don't emit explicit space items, which made words run together.
 */
export function joinTextItems(items) {
  let out = "";
  let prev = null;
  for (const it of items) {
    if (typeof it.str !== "string") continue; // marked-content markers
    if (!it.str && !it.hasEOL) continue;
    if (prev && !prev.hasEOL && it.str) {
      const size = Math.abs(it.transform[3]) || it.height || 10;
      const dy = Math.abs(it.transform[5] - prev.transform[5]);
      if (dy > size * 0.5) {
        if (!out.endsWith("\n")) out += "\n";
      } else {
        const gap = it.transform[4] - (prev.transform[4] + prev.width);
        if (gap > size * 0.15 && !/\s$/.test(out) && !/^\s/.test(it.str)) out += " ";
      }
    }
    out += it.str;
    if (it.hasEOL) out += "\n";
    prev = it;
  }
  return out;
}

const EDGE_LINES = 2;
const MIN_PAGES = 3;

// A line ending in a page number: "… Page 3", "… Page 3 of 10", "… 3/10".
const PAGE_NUMBER = /(?:\bpage\s*\d+(?:\s*(?:of|\/)\s*\d+)?|\b\d+\s*\/\s*\d+)\s*$/i;

function normalizeLine(line) {
  const s = line.trim().toLowerCase().replace(/\s+/g, " ");
  // Page furniture (short lines, or lines with a page number such as "IT-SEC-004 · Page 2 of 4")
  // differs between pages only by its numbers: ignore them so it is recognised as repeated.
  return s.split(" ").length <= 5 || PAGE_NUMBER.test(s) ? s.replace(/\d+/g, "#") : s;
}

/**
 * Remove running headers/footers: lines in the top or bottom EDGE_LINES of a page that repeat
 * on at least half the pages (and at least MIN_PAGES pages).
 */
export function stripRepeatedLines(pages) {
  if (pages.length < MIN_PAGES) return pages;
  const split = pages.map((p) => p.text.split("\n"));
  const edgeIdx = (lines) => {
    const nonEmpty = lines.map((l, i) => [l, i]).filter(([l]) => l.trim()).map(([, i]) => i);
    return new Set([...nonEmpty.slice(0, EDGE_LINES), ...nonEmpty.slice(-EDGE_LINES)]);
  };
  const edges = split.map(edgeIdx);

  const counts = new Map();
  split.forEach((lines, p) => {
    const seen = new Set([...edges[p]].map((i) => normalizeLine(lines[i])));
    for (const key of seen) counts.set(key, (counts.get(key) ?? 0) + 1);
  });
  const threshold = Math.max(MIN_PAGES, Math.ceil(pages.length / 2));
  const repeated = new Set([...counts].filter(([, c]) => c >= threshold).map(([k]) => k));
  if (!repeated.size) return pages;

  return pages.map((page, p) => ({
    ...page,
    text: split[p].filter((line, i) => !(edges[p].has(i) && repeated.has(normalizeLine(line)))).join("\n"),
  }));
}
