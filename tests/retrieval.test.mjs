import { test } from "node:test";
import assert from "node:assert/strict";
import { tokenize, BM25, rrf, mmr, hybridSearch, fusedRelevance } from "../web/retrieval.js";
import { joinTextItems, stripRepeatedLines } from "../web/pdftext.js";
import { buildPrompt, parseCitations } from "../web/rag.js";

// ---------- tokenize / BM25 ----------
test("tokenize lowercases, splits on punctuation and drops stopwords", () => {
  assert.deepEqual(tokenize("The Invoice #INV-2041 is due, in 30 days!"), ["invoice", "inv", "2041", "due", "30", "days"]);
});

test("BM25 ranks exact keyword matches first", () => {
  const docs = [
    "employees get paid leave every year",
    "invoice INV-2041 must be paid within 30 days",
    "the office is closed on public holidays",
  ];
  const bm25 = new BM25(docs.map(tokenize));
  const ranked = bm25.search(tokenize("INV-2041"));
  assert.equal(ranked[0].index, 1);
  assert.ok(ranked[0].score > 0);
  assert.equal(ranked.length, 1, "documents without any query term are not returned");
});

test("BM25 favours rarer terms", () => {
  const docs = ["alpha beta", "alpha gamma", "alpha delta"];
  const bm25 = new BM25(docs.map(tokenize));
  const ranked = bm25.search(tokenize("alpha gamma"));
  assert.equal(ranked[0].index, 1);
});

// ---------- fusion / diversity ----------
test("rrf combines rankings, rewarding items ranked well in both", () => {
  const fused = rrf([[0, 1, 2], [2, 1, 3]]);
  const order = fused.map((f) => f.index);
  assert.ok(order.indexOf(1) < order.indexOf(3));
  assert.ok(order.indexOf(2) < order.indexOf(3));
  assert.deepEqual(new Set(order), new Set([0, 1, 2, 3]));
});

test("mmr skips near-duplicates in favour of diverse results", () => {
  const q = [1, 0, 0];
  const cands = [
    { index: 0, vector: [0.99, 0.141, 0] },
    { index: 1, vector: [0.99, 0.141, 0] }, // exact duplicate of 0
    { index: 2, vector: [0.8, 0, 0.6] },
  ];
  const picked = mmr(q, cands, 2, 0.5).map((c) => c.index);
  assert.deepEqual(picked, [0, 2]);
});

test("hybridSearch finds keyword-only matches that vectors miss", () => {
  const chunks = [
    { text: "general information about company leave", vector: [1, 0] },
    { text: "reference code ZX-9 applies to contractors", vector: [0, 1] },
    { text: "more general leave information", vector: [0.95, 0.312] },
  ];
  const bm25 = new BM25(chunks.map((c) => tokenize(c.text)));
  const hits = hybridSearch({ queryVec: [1, 0], queryText: "what is ZX-9", chunks, bm25, k: 2 });
  assert.equal(hits.length, 2);
  assert.ok(hits.some((h) => h.chunk.text.includes("ZX-9")), "keyword match missing");
  for (const h of hits) assert.equal(typeof h.score, "number");
});

test("fusedRelevance spreads fused scores from 1 (best) to 0 (worst)", () => {
  // RRF scores are 1/(60 + rank): ranks 1 and 9 differ by only ~12%, so dividing by the top score
  // left an unrelated passage almost as "relevant" as the answer, and MMR's redundancy penalty
  // then dropped the answer's overlapping neighbour in its favour (found by the evaluation set).
  const fused = rrf([[0, 1, 2, 3, 4, 5, 6, 7, 8], [0, 1, 2, 3, 4, 5, 6, 7, 8]]);
  const rel = fusedRelevance(fused);
  assert.equal(rel[0], 1);
  assert.equal(rel.at(-1), 0);
  assert.ok(rel[1] - rel.at(-2) > 0.5, `ranks 2 and 8 should be far apart, got ${rel[1]} and ${rel.at(-2)}`);
  assert.deepEqual(fusedRelevance([{ index: 0, score: 0.5 }]), [1]);
});

test("hybridSearch on an empty index returns nothing", () => {
  assert.deepEqual(hybridSearch({ queryVec: [1], queryText: "x", chunks: [], bm25: new BM25([]), k: 4 }), []);
});

// ---------- PDF text ----------
const item = (str, x, y, width, { size = 10, eol = false } = {}) =>
  ({ str, transform: [size, 0, 0, size, x, y], width, height: size, hasEOL: eol });

test("joinTextItems inserts spaces between visually separated words", () => {
  const items = [item("Hello", 0, 100, 25), item("world", 28, 100, 25)];
  assert.equal(joinTextItems(items), "Hello world");
});

test("joinTextItems does not split a word drawn in two pieces", () => {
  const items = [item("Hel", 0, 100, 15), item("lo", 15.2, 100, 10)];
  assert.equal(joinTextItems(items), "Hello");
});

test("joinTextItems keeps explicit spaces and line breaks", () => {
  const items = [item("Line one", 0, 100, 40, { eol: true }), item("Line", 0, 88, 20), item(" ", 20, 88, 3), item("two", 23, 88, 15)];
  assert.equal(joinTextItems(items), "Line one\nLine two");
});

test("joinTextItems breaks lines when the baseline moves without an EOL flag", () => {
  const items = [item("First", 0, 100, 25), item("Second", 0, 85, 30)];
  assert.equal(joinTextItems(items), "First\nSecond");
});

test("stripRepeatedLines removes running headers/footers and page numbers", () => {
  const pages = [1, 2, 3, 4].map((n) => ({
    page: n,
    text: `ACME Corp Confidential\nBody text unique to page ${n}.\nMore content ${n}.\nPage ${n} of 4`,
  }));
  const cleaned = stripRepeatedLines(pages);
  for (const p of cleaned) {
    assert.ok(!p.text.includes("ACME Corp Confidential"), p.text);
    assert.ok(!/Page \d of 4/.test(p.text), p.text);
    assert.ok(p.text.includes(`unique to page ${p.page}`));
  }
});

test("stripRepeatedLines removes longer footers whose page number changes", () => {
  // e.g. "IT-SEC-004 · Page 2 of 4": six tokens, with a document ID as well as the page number.
  const bodies = ["Passwords need at least 14 characters.", "Screens lock after five minutes.", "Restricted data stays in SecureVault.", "Report incidents within thirty minutes."];
  const pages = bodies.map((body, i) => ({
    page: i + 1,
    text: `HELIX SYSTEMS PVT LTD | INTERNAL\n${body}\nFurther detail for this section.\nIT-SEC-004 · Page ${i + 1} of 4`,
  }));
  for (const p of stripRepeatedLines(pages)) {
    assert.ok(!p.text.includes("IT-SEC-004"), p.text);
    assert.ok(!p.text.includes("HELIX SYSTEMS"), p.text);
    assert.ok(p.text.includes(bodies[p.page - 1]), p.text);
  }
});

test("stripRepeatedLines leaves short documents and body lines alone", () => {
  const two = [{ page: 1, text: "Header\nA" }, { page: 2, text: "Header\nB" }];
  assert.deepEqual(stripRepeatedLines(two), two);
  const pages = [1, 2, 3, 4].map((n) => ({ page: n, text: `Title ${n}\nx\nThe same sentence in the body.\ny\nz\nEnd ${n}` }));
  for (const p of stripRepeatedLines(pages)) assert.ok(p.text.includes("The same sentence in the body."));
});

// ---------- prompt / citations ----------
test("buildPrompt numbers sources with file and page and asks for citations", () => {
  const p = buildPrompt("What is X?", [
    { text: "X is 42.", source: "a.pdf", page: 3 },
    { text: "Y is 7.", source: "b.pdf", page: 1 },
  ]);
  assert.match(p, /\[1\] \(a\.pdf, page 3\)\nX is 42\./);
  assert.match(p, /\[2\] \(b\.pdf, page 1\)\nY is 7\./);
  assert.match(p, /using ONLY the provided context/);
  assert.match(p, /I don't find that information in the internal documents\./);
  assert.match(p, /\[1\]/);
  assert.match(p, /Question: What is X\?$/);
});

test("parseCitations extracts valid source numbers", () => {
  assert.deepEqual(parseCitations("A [1], B [2][3] and [1, 4] but not [9] or [x].", 4), [1, 2, 3, 4]);
  assert.deepEqual(parseCitations("no citations", 4), []);
});
