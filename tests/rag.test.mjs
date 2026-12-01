import { test } from "node:test";
import assert from "node:assert/strict";
import { splitText, chunkPages, topK, buildPrompt, dot, normalizeCitations, parseCitations } from "../web/rag.js";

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

test("buildPrompt wraps all chunks in the context block", () => {
  const p = buildPrompt("What is X?", [{ text: "X is 42.", source: "a.pdf", page: 1 }, { text: "Y is 7.", source: "a.pdf", page: 2 }]);
  assert.match(p, /<context>\n\[1\][^]*X is 42\.[^]*\[2\][^]*Y is 7\.\n<\/context>/);
});

test("gpt-oss style citations are normalised to [n]", () => {
  assert.equal(normalizeCitations("27 days【1】."), "27 days[1].");
  assert.equal(normalizeCitations("see 【2†source】 and 【1, 3】"), "see [2] and [1, 3]");
  assert.equal(normalizeCitations("plain [1] stays"), "plain [1] stays");
  assert.deepEqual(parseCitations("Leave is 27 days【1】; travel is economy【2†L3-L5】.", 4), [1, 2]);
});

test("buildPrompt keeps refusals, allows direct inference and asks for every condition", () => {
  const p = buildPrompt("Q?", [{ text: "t", source: "a.pdf", page: 1 }]);
  assert.match(p, /ONLY the provided context/);
  assert.match(p, /Do not use outside knowledge/);
  assert.ok(p.includes(`say "I don't find that information in the internal documents."`));
  assert.match(p, /follows directly from the context/);
  assert.match(p, /every condition, exception and approval/);
});
