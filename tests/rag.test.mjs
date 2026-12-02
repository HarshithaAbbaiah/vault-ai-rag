import { test } from "node:test";
import assert from "node:assert/strict";
import { splitText, chunkPages, topK, buildPrompt, dot, normalizeCitations, parseCitations, retrievalQuery, MAX_HISTORY } from "../web/rag.js";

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

// ---------- Follow-up questions ----------
const turn = (question, answer) => ({ question, answer });

test("retrievalQuery is the question itself when there is no conversation", () => {
  assert.equal(retrievalQuery("How many sick days?", []), "How many sick days?");
  assert.equal(retrievalQuery("How many sick days?"), "How many sick days?");
});

test("retrievalQuery adds the previous question so a follow-up can be searched", () => {
  const history = [turn("What is the hotel limit in metro cities?", "INR 6,000 [1].")];
  assert.equal(retrievalQuery("And for international trips?", history), "What is the hotel limit in metro cities? And for international trips?");
});

test("retrievalQuery uses only the most recent question", () => {
  const history = [turn("Old topic?", "a"), turn("Hotel limits?", "b")];
  assert.equal(retrievalQuery("And abroad?", history), "Hotel limits? And abroad?");
});

test("buildPrompt without a conversation has no conversation block", () => {
  assert.ok(!buildPrompt("Q?", [{ text: "t", source: "a.pdf", page: 1 }]).includes("<conversation>"));
});

test("buildPrompt includes recent turns and keeps facts tied to the context", () => {
  const history = [turn("What is the hotel limit in metro cities?", "INR 6,000 per night [1].")];
  const p = buildPrompt("And for international trips?", [{ text: "USD 180 per night", source: "t.pdf", page: 1 }], history);
  assert.match(p, /<conversation>\nUser: What is the hotel limit in metro cities\?\nAssistant: INR 6,000 per night \[1\]\.\n<\/conversation>/);
  assert.match(p, /only to understand what the latest question refers to/);
  assert.match(p, /Question: And for international trips\?$/);
  assert.ok(p.indexOf("<conversation>") < p.indexOf("<context>"));
});

test("buildPrompt keeps only the last MAX_HISTORY turns and trims long answers", () => {
  const history = Array.from({ length: MAX_HISTORY + 2 }, (_, i) => turn(`Question ${i}?`, "x".repeat(2000)));
  const p = buildPrompt("Now?", [], history);
  assert.ok(!p.includes("Question 0?") && !p.includes("Question 1?"));
  assert.ok(p.includes(`Question ${MAX_HISTORY + 1}?`));
  assert.ok(p.length < 2000 * MAX_HISTORY, "long answers must be trimmed");
});

test("buildPrompt tells the model not to answer about one organisation from another's documents", () => {
  // Found by the evaluation: asked about Helix's annual leave, the model answered with Northstar's.
  const p = buildPrompt("How many leave days do Helix employees get?", [{ text: "18 days", source: "Northstar_Employee_Handbook.pdf", page: 1 }]);
  assert.match(p, /names an organisation, document or policy/);
  assert.match(p, /from a different source does not answer it/);
});
