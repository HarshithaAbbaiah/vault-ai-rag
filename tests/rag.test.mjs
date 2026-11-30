import { test } from "node:test";
import assert from "node:assert/strict";
import { splitText, chunkPages, topK, buildPrompt, dot } from "../web/rag.js";

test("short text stays a single chunk", () => {
  assert.deepEqual(splitText("hello world"), ["hello world"]);
});

test("empty / whitespace text yields no chunks", () => {
  assert.deepEqual(splitText(""), []);
  assert.deepEqual(splitText("   \n\n  "), []);
});

test("long text is split into chunks no larger than the chunk size", () => {
  const words = Array.from({ length: 2000 }, (_, i) => `word${i}`).join(" ");
  const chunks = splitText(words, 1000, 200);
  assert.ok(chunks.length > 1);
  for (const c of chunks) assert.ok(c.length <= 1000, `chunk too long: ${c.length}`);
});

test("consecutive chunks overlap", () => {
  const words = Array.from({ length: 2000 }, (_, i) => `w${i}`).join(" ");
  const chunks = splitText(words, 1000, 200);
  for (let i = 1; i < chunks.length; i++) {
    const prevTail = chunks[i - 1].split(" ").slice(-5);
    const head = chunks[i].split(" ");
    assert.ok(prevTail.some((w) => head.includes(w)), `no overlap between chunk ${i - 1} and ${i}`);
  }
});

test("paragraph breaks are preferred split points", () => {
  const para = "a".repeat(600);
  const chunks = splitText(`${para}\n\n${para}`, 1000, 200);
  assert.deepEqual(chunks, [para, para]);
});

test("unbroken text longer than the chunk size is still split", () => {
  const chunks = splitText("x".repeat(2500), 1000, 200);
  for (const c of chunks) assert.ok(c.length <= 1000);
  assert.equal(chunks.join("").replace(/x/g, "").length, 0);
});

test("chunkPages keeps source and page metadata", () => {
  const out = chunkPages([
    { text: "alpha", source: "a.pdf", page: 1 },
    { text: "beta", source: "b.pdf", page: 3 },
  ]);
  assert.deepEqual(out, [
    { text: "alpha", source: "a.pdf", page: 1 },
    { text: "beta", source: "b.pdf", page: 3 },
  ]);
});

test("topK returns the most similar chunks, best first", () => {
  const chunks = [
    { text: "x", vector: [1, 0] },
    { text: "y", vector: [0, 1] },
    { text: "xy", vector: [Math.SQRT1_2, Math.SQRT1_2] },
  ];
  const hits = topK([1, 0], chunks, 2);
  assert.deepEqual(hits.map((h) => h.chunk.text), ["x", "xy"]);
  assert.equal(dot([1, 2], [3, 4]), 11);
});

test("buildPrompt includes context and question", () => {
  const p = buildPrompt("What is X?", [{ text: "X is 42." }, { text: "Y is 7." }]);
  assert.match(p, /<context>\nX is 42\.\n\nY is 7\.\n<\/context>/);
  assert.match(p, /Question: What is X\?$/);
  assert.match(p, /based ONLY on the provided context/);
});
