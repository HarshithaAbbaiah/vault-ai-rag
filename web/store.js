// Persistent knowledge base in IndexedDB: documents and their embedded chunks.
// Everything stays in this browser profile; nothing is uploaded.

export const EMBED_MODEL_ID = "Xenova/all-MiniLM-L6-v2@751bff3/q8";
const DB_VERSION = 1;

const req = (r) => new Promise((resolve, reject) => {
  r.onsuccess = () => resolve(r.result);
  r.onerror = () => reject(r.error);
});
const done = (tx) => new Promise((resolve, reject) => {
  tx.oncomplete = () => resolve();
  tx.onerror = () => reject(tx.error);
  tx.onabort = () => reject(tx.error ?? new Error("Transaction aborted"));
});

export async function openStore(name = "vaultai") {
  const open = indexedDB.open(name, DB_VERSION);
  open.onupgradeneeded = () => {
    const db = open.result;
    db.createObjectStore("documents", { keyPath: "id" });
    const chunks = db.createObjectStore("chunks", { keyPath: "key", autoIncrement: true });
    chunks.createIndex("docId", "docId");
  };
  const db = await req(open);

  async function deleteChunksOf(chunkStore, docId) {
    const keys = await req(chunkStore.index("docId").getAllKeys(docId));
    for (const key of keys) chunkStore.delete(key);
  }

  return {
    /** All documents, oldest first, with `stale: true` if indexed by another embedding model. */
    async listDocuments() {
      const tx = db.transaction("documents");
      const docs = await req(tx.objectStore("documents").getAll());
      return docs
        .map((d) => ({ ...d, stale: d.embedModel !== EMBED_MODEL_ID }))
        .sort((a, b) => a.addedAt - b.addedAt);
    },

    /** All chunks of non-stale documents: [{ text, page, source, docId, vector }]. */
    async loadChunks() {
      const tx = db.transaction(["documents", "chunks"]);
      const [docs, chunks] = await Promise.all([
        req(tx.objectStore("documents").getAll()),
        req(tx.objectStore("chunks").getAll()),
      ]);
      const current = new Map(docs.filter((d) => d.embedModel === EMBED_MODEL_ID).map((d) => [d.id, d]));
      return chunks
        .filter((c) => current.has(c.docId))
        .map(({ key, ...c }) => ({ ...c, source: current.get(c.docId).name }));
    },

    /** Insert or replace a document and its chunks atomically. */
    async saveDocument(document, chunks) {
      const tx = db.transaction(["documents", "chunks"], "readwrite");
      const chunkStore = tx.objectStore("chunks");
      await deleteChunksOf(chunkStore, document.id);
      tx.objectStore("documents").put({
        embedModel: EMBED_MODEL_ID,
        ...document,
        chunkCount: chunks.length,
        addedAt: Date.now(),
      });
      for (const c of chunks) {
        chunkStore.add({ docId: document.id, text: c.text, page: c.page, vector: c.vector });
      }
      await done(tx);
    },

    async deleteDocument(id) {
      const tx = db.transaction(["documents", "chunks"], "readwrite");
      tx.objectStore("documents").delete(id);
      await deleteChunksOf(tx.objectStore("chunks"), id);
      await done(tx);
    },

    async clearAll() {
      const tx = db.transaction(["documents", "chunks"], "readwrite");
      tx.objectStore("documents").clear();
      tx.objectStore("chunks").clear();
      await done(tx);
    },

    close() {
      db.close();
    },
  };
}
