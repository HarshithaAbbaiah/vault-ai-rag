import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { chunkPages, buildPrompt, parseCitations, TOP_K } from "./rag.js";
import { BM25, tokenize, hybridSearch } from "./retrieval.js";
import { joinTextItems, stripRepeatedLines } from "./pdftext.js";
import { renderAnswer } from "./render.js";
import { askGroq } from "./groq.js";
import { Embedder } from "./embedder.js";
import { openStore } from "./store.js";

// All libraries, the model and the WebAssembly runtime are served from this site; nothing from a CDN.
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// The embedding model (all-MiniLM-L6-v2, as in the Python version) runs in a Web Worker pool.
const embedder = new Embedder();
const KEY_STORAGE = "vaultai.groqKey";

const $ = (id) => document.getElementById(id);
const els = {
  apiKey: $("api-key"),
  remember: $("remember-key"),
  files: $("files"),
  ingest: $("ingest"),
  status: $("ingest-status"),
  docList: $("doc-list"),
  docSummary: $("doc-summary"),
  clearAll: $("clear-all"),
  form: $("ask-form"),
  question: $("question"),
  ask: $("ask"),
  cancel: $("cancel"),
  warning: $("warning"),
  answer: $("answer"),
  sources: $("sources"),
  sourcesList: $("sources-list"),
};

// The in-memory "brain": [{ text, source, page, docId, vector }], mirrored from IndexedDB.
let index = [];
let bm25 = null; // keyword index over `index`, rebuilt lazily when the index changes
let store = null; // null if IndexedDB is unavailable (e.g. some private-browsing modes)
let busy = false;

// ---------- API key (kept only in the browser) ----------
const savedKey = localStorage.getItem(KEY_STORAGE);
if (savedKey) {
  els.apiKey.value = savedKey;
  els.remember.checked = true;
}
function persistKey() {
  const key = els.apiKey.value.trim();
  if (els.remember.checked && key) localStorage.setItem(KEY_STORAGE, key);
  else localStorage.removeItem(KEY_STORAGE);
}
els.apiKey.addEventListener("change", persistKey);
els.remember.addEventListener("change", persistKey);

// ---------- Knowledge base ----------
function setStatus(text, kind = "info") {
  els.status.textContent = text;
  els.status.className = `status ${kind}`;
}

function setBusy(value) {
  busy = value;
  els.ingest.disabled = busy || els.files.files.length === 0;
  els.clearAll.disabled = busy || els.docList.children.length === 0;
  for (const b of els.docList.querySelectorAll("button")) b.disabled = busy;
}

async function refreshKnowledgeBase() {
  const docs = store ? await store.listDocuments() : [];
  if (store) index = await store.loadChunks();
  bm25 = null;
  els.docList.replaceChildren(
    ...docs.map((d) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "doc-name";
      name.textContent = d.name;
      name.title = d.name;
      const meta = document.createElement("span");
      meta.className = "doc-meta";
      meta.textContent = d.stale ? "re-ingest needed" : `${d.pages} p · ${d.chunkCount} chunks`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "icon-button";
      remove.textContent = "✕";
      remove.setAttribute("aria-label", `Remove ${d.name}`);
      remove.addEventListener("click", async () => {
        setBusy(true);
        try {
          await store.deleteDocument(d.id);
          await refreshKnowledgeBase();
          setStatus(`Removed ${d.name}.`, "info");
        } finally {
          setBusy(false);
        }
      });
      li.append(name, meta, remove);
      return li;
    }),
  );
  const chunkCount = index.length;
  els.docSummary.textContent = docs.length
    ? `${docs.length} document${docs.length > 1 ? "s" : ""} · ${chunkCount} chunks`
    : "No documents yet.";
  setBusy(busy);
}

async function sha256Hex(buffer) {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readPdf(file) {
  const data = await file.arrayBuffer();
  const id = await sha256Hex(data); // same file content => same document, even if renamed
  const pdf = await pdfjsLib.getDocument({ data, isEvalSupported: false }).promise;
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const content = await (await pdf.getPage(n)).getTextContent();
    pages.push({ text: joinTextItems(content.items), source: file.name, page: n });
  }
  await pdf.destroy();
  return { id, pages: stripRepeatedLines(pages) };
}

els.files.addEventListener("change", () => setBusy(busy));

els.ingest.addEventListener("click", async () => {
  const files = [...els.files.files];
  if (!files.length) return;
  setBusy(true);
  try {
    const parsed = [];
    const failed = [];
    for (const [i, file] of files.entries()) {
      setStatus(`Reading ${file.name} (${i + 1}/${files.length})…`);
      try {
        const { id, pages } = await readPdf(file);
        const chunks = chunkPages(pages);
        if (!chunks.length) throw new Error("no text layer (scanned PDF?)");
        parsed.push({ doc: { id, name: file.name, size: file.size, pages: pages.length }, chunks });
      } catch (err) {
        console.warn(`Skipped ${file.name}:`, err);
        failed.push(`${file.name}: ${err.name === "PasswordException" ? "password-protected" : err.message}`);
      }
    }

    const allChunks = parsed.flatMap((p) => p.chunks);
    if (!allChunks.length) {
      throw new Error(`No readable text in the selected files.${failed.length ? ` ${failed.join("; ")}` : ""}`);
    }

    setStatus("Loading embedding model…");
    await embedder.ready();

    setStatus(`Indexing 0/${allChunks.length} chunks…`);
    const vectors = await embedder.embed(
      allChunks.map((c) => c.text),
      (done, total) =>
        setStatus(`Indexing ${done}/${total} chunks (${embedder.device}, ${embedder.workerCount} worker${embedder.workerCount > 1 ? "s" : ""})…`),
    );
    allChunks.forEach((c, j) => (c.vector = vectors[j]));

    if (store) {
      for (const { doc, chunks } of parsed) await store.saveDocument(doc, chunks);
      navigator.storage?.persist?.(); // ask the browser not to evict the knowledge base
    } else {
      // No IndexedDB: keep this session's documents in memory only.
      const ids = new Set(parsed.map((p) => p.doc.id));
      index = index.filter((c) => !ids.has(c.docId))
        .concat(parsed.flatMap(({ doc, chunks }) => chunks.map((c) => ({ ...c, docId: doc.id }))));
    }
    await refreshKnowledgeBase();
    bm25 = null;

    els.files.value = "";
    const summary = `Brain Updated! ${allChunks.length} chunks indexed.`;
    if (failed.length) setStatus(`${summary} Skipped ${failed.length} file(s): ${failed.join("; ")}`, "warn");
    else setStatus(summary, "ok");
  } catch (err) {
    console.error(err);
    setStatus(`Ingestion failed: ${err.message}`, "error");
  } finally {
    setBusy(false);
  }
});

els.clearAll.addEventListener("click", async () => {
  if (!confirm("Delete all documents from this browser? This cannot be undone.")) return;
  setBusy(true);
  try {
    if (store) await store.clearAll();
    index = [];
    await refreshKnowledgeBase();
    setStatus("All documents deleted.", "info");
  } finally {
    setBusy(false);
  }
});

// ---------- Question answering ----------
function showWarning(text, isError = false) {
  els.warning.textContent = text;
  els.warning.className = isError ? "warning error" : "warning";
  els.warning.hidden = false;
}

function renderSources(hits, cited) {
  els.sourcesList.replaceChildren(
    ...hits.map(({ chunk, score }, i) => {
      const n = i + 1;
      const div = document.createElement("div");
      div.className = `source${cited.includes(n) ? " cited" : ""}`;
      div.id = `source-${n}`;
      const h = document.createElement("h3");
      h.textContent = `[${n}] 📄 Source: ${chunk.source}, page ${chunk.page}`;
      const meta = document.createElement("span");
      meta.className = "source-meta";
      meta.textContent = `${cited.includes(n) ? "cited · " : ""}similarity ${score.toFixed(2)}`;
      h.append(" ", meta);
      const p = document.createElement("p");
      p.textContent = chunk.text;
      div.append(h, p);
      return div;
    }),
  );
  els.sources.hidden = false;
}

// Open the sources panel when a citation is clicked.
els.answer.addEventListener("click", (e) => {
  if (e.target.closest("a.cite")) els.sources.open = true;
});

let pending = null;

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const question = els.question.value.trim();
  if (!question) return;

  els.warning.hidden = true;
  els.answer.hidden = true;
  els.sources.hidden = true;

  if (!index.length) return showWarning("Please upload documents to build the brain.");
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) return showWarning("Please enter your Groq API key in the sidebar.");

  els.ask.disabled = true;
  els.cancel.hidden = false;
  els.answer.textContent = "Thinking…";
  els.answer.className = "answer loading";
  els.answer.hidden = false;
  pending = new AbortController();
  try {
    const [queryVec] = await embedder.embed([question]);
    bm25 ??= new BM25(index.map((c) => tokenize(c.text)));
    const hits = hybridSearch({ queryVec, queryText: question, chunks: index, bm25, k: TOP_K });

    // Stream the answer, re-rendering at most once per animation frame.
    let latest = "";
    let frame = 0;
    const answer = await askGroq({
      apiKey,
      prompt: buildPrompt(question, hits.map((h) => h.chunk)),
      signal: pending.signal,
      onToken: (text) => {
        latest = text;
        els.answer.className = "answer streaming";
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          renderAnswer(els.answer, latest, hits.length);
        });
      },
    });
    cancelAnimationFrame(frame);
    renderAnswer(els.answer, answer, hits.length);
    els.answer.className = "answer";
    renderSources(hits, parseCitations(answer, hits.length));
  } catch (err) {
    els.answer.hidden = true;
    if (err.name === "AbortError") {
      showWarning("Cancelled.");
    } else {
      console.error(err);
      showWarning(err.message, true);
    }
  } finally {
    pending = null;
    els.ask.disabled = false;
    els.cancel.hidden = true;
  }
});

els.cancel.addEventListener("click", () => pending?.abort());

// ---------- Startup: restore the saved knowledge base ----------
try {
  store = await openStore();
} catch (err) {
  console.warn("IndexedDB unavailable; documents will not be saved between visits.", err);
  setStatus("This browser can't store data, so documents will be kept for this visit only.", "warn");
}
await refreshKnowledgeBase();
if (store && index.length) setStatus(`Restored ${index.length} chunks from this browser.`, "ok");
