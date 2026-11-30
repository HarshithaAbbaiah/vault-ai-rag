import "fake-indexeddb/auto";
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { openStore, EMBED_MODEL_ID } from "../web/store.js";

let n = 0;
let store;
beforeEach(async () => {
  store = await openStore(`test-db-${n++}`);
});

const doc = (id, name = `${id}.pdf`) => ({ id, name, size: 100, pages: 2 });
const chunk = (text, page = 1) => ({ text, page, vector: new Float32Array([0.6, 0.8]) });

test("a new store is empty", async () => {
  assert.deepEqual(await store.listDocuments(), []);
  assert.deepEqual(await store.loadChunks(), []);
});

test("saves a document with its chunks and reads them back", async () => {
  await store.saveDocument(doc("a"), [chunk("one"), chunk("two", 2)]);
  const docs = await store.listDocuments();
  assert.equal(docs.length, 1);
  assert.equal(docs[0].name, "a.pdf");
  assert.equal(docs[0].chunkCount, 2);
  assert.equal(docs[0].embedModel, EMBED_MODEL_ID);
  assert.ok(docs[0].addedAt > 0);

  const chunks = await store.loadChunks();
  assert.deepEqual(chunks.map((c) => [c.text, c.page, c.source, c.docId]), [
    ["one", 1, "a.pdf", "a"],
    ["two", 2, "a.pdf", "a"],
  ]);
  assert.ok(chunks[0].vector instanceof Float32Array);
  assert.deepEqual([...chunks[0].vector].map((x) => +x.toFixed(2)), [0.6, 0.8]);
});

test("saving the same document id again replaces its chunks", async () => {
  await store.saveDocument(doc("a"), [chunk("old1"), chunk("old2")]);
  await store.saveDocument(doc("a"), [chunk("new")]);
  assert.equal((await store.listDocuments()).length, 1);
  assert.deepEqual((await store.loadChunks()).map((c) => c.text), ["new"]);
});

test("deleting a document removes only its chunks", async () => {
  await store.saveDocument(doc("a"), [chunk("a1")]);
  await store.saveDocument(doc("b"), [chunk("b1"), chunk("b2")]);
  await store.deleteDocument("a");
  assert.deepEqual((await store.listDocuments()).map((d) => d.id), ["b"]);
  assert.deepEqual((await store.loadChunks()).map((c) => c.text).sort(), ["b1", "b2"]);
});

test("clearAll empties everything", async () => {
  await store.saveDocument(doc("a"), [chunk("a1")]);
  await store.clearAll();
  assert.deepEqual(await store.listDocuments(), []);
  assert.deepEqual(await store.loadChunks(), []);
});

test("documents indexed with a different embedding model are reported as stale and not loaded", async () => {
  await store.saveDocument(doc("a"), [chunk("current")]);
  await store.saveDocument({ ...doc("old"), embedModel: "some-other-model" }, [chunk("stale")]);
  const docs = await store.listDocuments();
  assert.equal(docs.find((d) => d.id === "old").stale, true);
  assert.equal(docs.find((d) => d.id === "a").stale, false);
  assert.deepEqual((await store.loadChunks()).map((c) => c.text), ["current"]);
});

test("documents are listed oldest first", async () => {
  await store.saveDocument(doc("first"), [chunk("x")]);
  await new Promise((r) => setTimeout(r, 5));
  await store.saveDocument(doc("second"), [chunk("y")]);
  assert.deepEqual((await store.listDocuments()).map((d) => d.id), ["first", "second"]);
});

test("data survives reopening the database", async () => {
  const name = `reopen-${n++}`;
  const s1 = await openStore(name);
  await s1.saveDocument(doc("a"), [chunk("persisted")]);
  s1.close();
  const s2 = await openStore(name);
  assert.deepEqual((await s2.loadChunks()).map((c) => c.text), ["persisted"]);
});
