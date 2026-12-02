import "@fontsource-variable/inter/wght.css";
import "@fontsource-variable/jetbrains-mono/wght.css";
import "./style.css";
import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { chunkPages, buildPrompt, parseCitations, retrievalQuery, TOP_K, MAX_HISTORY } from "./rag.js";
import { BM25, tokenize, hybridSearch } from "./retrieval.js";
import { joinTextItems, stripRepeatedLines } from "./pdftext.js";
import { renderAnswer } from "./render.js";
import { askGroq } from "./groq.js";
import { Embedder } from "./embedder.js";
import { openStore } from "./store.js";

// All libraries, fonts, the model and the WebAssembly runtime are served from this site.
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;

// The embedding model (all-MiniLM-L6-v2, as in the Python version) runs in a Web Worker pool.
const embedder = new Embedder();

// Earlier versions asked visitors for their own Groq key and could save it here. The key now
// lives in the VaultAI proxy, so remove any copy left in this browser.
localStorage.removeItem("vaultai.groqKey");

const $ = (id) => document.getElementById(id);
const els = {
  files: $("files"),
  dropZone: $("drop-zone"),
  dropSub: $("drop-sub"),
  ingest: $("ingest"),
  progress: $("progress"),
  progressBar: $("progress-bar"),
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
  answerEmpty: $("answer-empty"),
  answerMeta: $("answer-meta"),
  threadHead: $("thread-head"),
  thread: $("thread"),
  newChat: $("new-chat"),
  currentQuestion: $("current-question"),
  sources: $("sources"),
  sourcesEmpty: $("sources-empty"),
  sourcesList: $("sources-list"),
  kpiDocs: $("kpi-docs"),
  kpiPages: $("kpi-pages"),
  kpiChunks: $("kpi-chunks"),
  kpiLatency: $("kpi-latency"),
  engineValue: $("engine-value"),
  engineDot: document.querySelector("#chip-engine .dot"),
};

// The in-memory "brain": [{ text, source, page, docId, vector }], mirrored from IndexedDB.
let index = [];
let bm25 = null; // keyword index over `index`, rebuilt lazily when the index changes
let store = null; // null if IndexedDB is unavailable (e.g. some private-browsing modes)
let busy = false;

const fmt = new Intl.NumberFormat();
const ms = (t) => (t >= 1000 ? `${(t / 1000).toFixed(1)}s` : `${Math.round(t)}ms`);
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// ---------- Status chips ----------
function setChip(dot, valueEl, value, state) {
  valueEl.textContent = value;
  dot.className = `dot${state ? ` ${state}` : ""}`;
}
function updateEngineChip(loading = false) {
  if (loading) return setChip(els.engineDot, els.engineValue, "loading", "busy");
  if (!embedder.device) return setChip(els.engineDot, els.engineValue, "standby", "");
  const label = embedder.device === "webgpu" ? "webgpu" : `wasm ×${embedder.workerCount}`;
  setChip(els.engineDot, els.engineValue, label, "ok");
}
// ---------- Knowledge base ----------
function setStatus(text, kind = "info") {
  els.status.textContent = text;
  els.status.className = `status ${kind}`;
}

function setProgress(fraction) {
  // fraction: null = hidden, NaN = indeterminate, 0..1 = determinate
  els.progress.hidden = fraction === null;
  els.progress.classList.toggle("indeterminate", Number.isNaN(fraction));
  if (fraction !== null && !Number.isNaN(fraction)) els.progressBar.style.width = `${Math.round(fraction * 100)}%`;
  else els.progressBar.style.width = "";
}

function setBusy(value) {
  busy = value;
  els.ingest.disabled = busy || els.files.files.length === 0;
  els.clearAll.disabled = busy || els.docList.children.length === 0;
  for (const b of els.docList.querySelectorAll("button")) b.disabled = busy;
}

function updateSelectedFiles() {
  const files = [...els.files.files];
  els.dropSub.textContent = files.length
    ? files.length === 1 ? files[0].name : `${files.length} files selected`
    : "Upload company documents";
  setBusy(busy);
}

async function refreshKnowledgeBase() {
  const docs = store ? await store.listDocuments() : [];
  if (store) index = await store.loadChunks();
  bm25 = null;
  els.docList.replaceChildren(
    ...docs.map((d) => {
      const li = document.createElement("li");
      if (d.stale) li.className = "stale";
      const name = document.createElement("span");
      name.className = "doc-name";
      name.textContent = d.name;
      name.title = d.name;
      const meta = document.createElement("span");
      meta.className = "doc-meta";
      meta.textContent = d.stale ? "re-ingest needed" : `${plural(d.pages, "page")} · ${plural(d.chunkCount, "chunk")}`;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "icon-button";
      remove.textContent = "✕";
      remove.title = "Remove";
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

  const live = docs.filter((d) => !d.stale);
  const pageCount = store
    ? live.reduce((a, d) => a + (d.pages ?? 0), 0)
    : new Set(index.map((c) => `${c.docId}:${c.page}`)).size;
  const docCount = store ? docs.length : new Set(index.map((c) => c.docId)).size;
  els.kpiDocs.textContent = fmt.format(docCount);
  els.kpiPages.textContent = fmt.format(pageCount);
  els.kpiChunks.textContent = fmt.format(index.length);
  els.docSummary.textContent = docCount ? `${plural(docCount, "document")} · ${plural(index.length, "chunk")}` : "No documents yet.";
  setBusy(busy);
}

async function sha256Hex(buffer) {
  const hash = await crypto.subtle.digest("SHA-256", buffer);
  return [...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function readPdf(file) {
  const data = await file.arrayBuffer();
  const id = await sha256Hex(data); // same file content => same document, even if renamed
  // Release the document through its loading task (pdf.js 6 removed PDFDocumentProxy.destroy),
  // and do it even when a page fails to parse, so the pdf.js worker doesn't keep the file.
  const task = pdfjsLib.getDocument({ data, isEvalSupported: false });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      const content = await (await pdf.getPage(n)).getTextContent();
      pages.push({ text: joinTextItems(content.items), source: file.name, page: n });
    }
    return { id, pages: stripRepeatedLines(pages) };
  } finally {
    await task.destroy();
  }
}

els.files.addEventListener("change", updateSelectedFiles);
for (const type of ["dragenter", "dragover"]) {
  els.dropZone.addEventListener(type, () => els.dropZone.classList.add("dragover"));
}
for (const type of ["dragleave", "drop"]) {
  els.dropZone.addEventListener(type, () => els.dropZone.classList.remove("dragover"));
}

els.ingest.addEventListener("click", async () => {
  const files = [...els.files.files];
  if (!files.length) return;
  setBusy(true);
  setProgress(NaN);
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
    updateEngineChip(true);
    await embedder.ready();
    updateEngineChip();

    setStatus(`Indexing 0/${allChunks.length} chunks…`);
    setProgress(0);
    const vectors = await embedder.embed(allChunks.map((c) => c.text), (done, total) => {
      setProgress(done / total);
      setStatus(`Indexing ${done}/${total} chunks (${embedder.device}, ${plural(embedder.workerCount, "worker")})…`);
    });
    allChunks.forEach((c, j) => (c.vector = vectors[j]));

    if (store) {
      for (const { doc, chunks } of parsed) await store.saveDocument(doc, chunks);
      navigator.storage?.persist?.(); // ask the browser not to evict the knowledge base
    } else {
      // No IndexedDB: keep this session's documents in memory only.
      const ids = new Set(parsed.map((p) => p.doc.id));
      index = index.filter((c) => !ids.has(c.docId))
        .concat(parsed.flatMap(({ doc, chunks }) => chunks.map((c) => ({ ...c, source: doc.name, docId: doc.id }))));
    }
    await refreshKnowledgeBase();

    els.files.value = "";
    updateSelectedFiles();
    const summary = `Brain Updated! ${allChunks.length} chunks indexed.`;
    if (failed.length) setStatus(`${summary} Skipped ${failed.length} file(s): ${failed.join("; ")}`, "warn");
    else setStatus(summary, "ok");
  } catch (err) {
    console.error(err);
    updateEngineChip();
    setStatus(`Ingestion failed: ${err.message}`, "error");
  } finally {
    setProgress(null);
    setBusy(false);
  }
});

els.clearAll.addEventListener("click", async () => {
  if (!confirm("Delete all documents from this browser? This cannot be undone.")) return;
  setBusy(true);
  try {
    if (store) await store.clearAll();
    index = [];
    resetConversation();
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

function showAnswerArea(state) {
  // state: "empty" | "answer"
  els.answerEmpty.hidden = state !== "empty" || conversation.length > 0;
  els.answer.hidden = state !== "answer";
  els.currentQuestion.hidden = state !== "answer";
  if (state === "empty") els.answerMeta.hidden = true;
}

// ---------- Follow-up questions ----------
// Earlier turns of this conversation, oldest first: [{ question, answer }].
let conversation = [];

/** Show earlier turns above the current answer. Their citations aren't linked: the source cards show the latest answer's passages. */
function renderThread() {
  els.threadHead.hidden = conversation.length === 0;
  els.thread.replaceChildren(
    ...conversation.map(({ question, answer }) => {
      const li = document.createElement("li");
      const q = document.createElement("p");
      q.className = "turn-q";
      q.textContent = question;
      const a = document.createElement("div");
      a.className = "answer";
      renderAnswer(a, answer, 0);
      li.append(q, a);
      return li;
    }),
  );
}

function resetConversation() {
  conversation = [];
  renderThread();
  showAnswerArea("empty");
  els.sources.hidden = true;
  els.sourcesEmpty.hidden = false;
}

els.newChat.addEventListener("click", () => {
  pending?.abort();
  resetConversation();
  els.warning.hidden = true;
  els.question.focus();
});

/** Fill `el` with `text`, wrapping query keywords in <mark> (text nodes only; no HTML parsing). */
function highlightInto(el, text, terms) {
  if (!terms.length) return void (el.textContent = text);
  const escaped = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(${escaped.join("|")})(?![\\p{L}\\p{N}])`, "giu");
  let last = 0;
  for (const m of text.matchAll(re)) {
    el.append(text.slice(last, m.index));
    const mark = document.createElement("mark");
    mark.textContent = m[0];
    el.append(mark);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last));
}

let lastQueryTerms = [];

function renderSources(hits, cited = []) {
  const best = Math.max(...hits.map((h) => h.score), 0.0001);
  els.sourcesList.replaceChildren(
    ...hits.map(({ chunk, score }, i) => {
      const n = i + 1;
      const isCited = cited.includes(n);
      const card = document.createElement("article");
      card.className = `source${isCited ? " cited" : ""}`;
      card.id = `source-${n}`;

      const head = document.createElement("div");
      head.className = "source-head";
      const num = document.createElement("span");
      num.className = "source-num";
      num.textContent = n;
      const h = document.createElement("h3");
      h.textContent = `${chunk.source}, page ${chunk.page}`;
      h.title = h.textContent;
      const meta = document.createElement("span");
      meta.className = "source-meta";
      meta.textContent = `${isCited ? "cited · " : ""}sim ${score.toFixed(2)}`;
      head.append(num, h, meta);

      const bar = document.createElement("div");
      bar.className = "score";
      bar.setAttribute("aria-hidden", "true");
      const fill = document.createElement("span");
      fill.style.width = `${Math.max(4, Math.round((Math.max(score, 0) / best) * 100))}%`;
      bar.append(fill);

      const p = document.createElement("p");
      highlightInto(p, chunk.text, lastQueryTerms);
      card.append(head, bar, p);
      return card;
    }),
  );
  els.sources.hidden = false;
  els.sourcesEmpty.hidden = true;

  // Offer "Show more" only on passages that are actually clamped.
  for (const card of els.sourcesList.children) {
    const p = card.querySelector("p");
    if (p.scrollHeight <= p.clientHeight + 1) continue;
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "source-toggle";
    toggle.textContent = "Show more";
    toggle.setAttribute("aria-expanded", "false");
    toggle.addEventListener("click", () => {
      const open = card.classList.toggle("expanded");
      toggle.textContent = open ? "Show less" : "Show more";
      toggle.setAttribute("aria-expanded", String(open));
    });
    card.append(toggle);
  }
}

// Citation click: bring the source into view and flash it.
els.answer.addEventListener("click", (e) => {
  const link = e.target.closest("a.cite");
  if (!link) return;
  e.preventDefault();
  const card = document.getElementById(`source-${link.dataset.source}`);
  if (!card) return;
  card.scrollIntoView({ behavior: "smooth", block: "nearest" });
  card.classList.add("flash");
  setTimeout(() => card.classList.remove("flash"), 900);
});

let pending = null;

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const question = els.question.value.trim();
  if (!question) return;

  els.warning.hidden = true;
  if (!index.length) return showWarning("Please upload documents to build the brain.");

  els.ask.disabled = true;
  els.cancel.hidden = false;
  els.sources.hidden = true;
  els.sourcesEmpty.hidden = false;
  els.answerMeta.hidden = true;
  // Earlier turns move into the thread; this question becomes the current one.
  const history = conversation.slice(-MAX_HISTORY);
  renderThread();
  els.currentQuestion.textContent = question;
  showAnswerArea("answer");
  els.answer.textContent = "Retrieving";
  els.answer.className = "answer loading";
  pending = new AbortController();
  const t0 = performance.now();
  try {
    if (!embedder.device) updateEngineChip(true);
    // A follow-up ("And for international trips?") is searched together with the previous question.
    const query = retrievalQuery(question, history);
    const [queryVec] = await embedder.embed([query]);
    updateEngineChip();
    bm25 ??= new BM25(index.map((c) => tokenize(c.text)));
    const hits = hybridSearch({ queryVec, queryText: query, chunks: index, bm25, k: TOP_K });
    const tRetrieved = performance.now();
    lastQueryTerms = [...new Set(tokenize(question))].filter((t) => t.length > 2 || /\d/.test(t));
    renderSources(hits);
    els.answer.textContent = "Generating";

    // Stream the answer, re-rendering at most once per animation frame.
    let latest = "";
    let frame = 0;
    let tFirst = 0;
    const answer = await askGroq({
      prompt: buildPrompt(question, hits.map((h) => h.chunk), history),
      signal: pending.signal,
      onToken: (text) => {
        tFirst ||= performance.now();
        latest = text;
        els.answer.className = "answer streaming";
        frame ||= requestAnimationFrame(() => {
          frame = 0;
          renderAnswer(els.answer, latest, hits.length);
        });
      },
    });
    cancelAnimationFrame(frame);
    const tDone = performance.now();
    renderAnswer(els.answer, answer, hits.length);
    els.answer.className = "answer";
    const cited = parseCitations(answer, hits.length);
    renderSources(hits, cited);

    els.kpiLatency.textContent = ms(tDone - t0);
    els.answerMeta.textContent = [
      `retrieval ${ms(tRetrieved - t0)}`,
      tFirst ? `first token ${ms(tFirst - tRetrieved)}` : null,
      `total ${ms(tDone - t0)}`,
      `${cited.length}/${hits.length} sources cited`,
    ].filter(Boolean).join("  ·  ");
    els.answerMeta.hidden = false;
    // Remember this turn so the next question can follow up on it.
    conversation.push({ question, answer });
    els.threadHead.hidden = false;
    els.question.value = "";
  } catch (err) {
    updateEngineChip();
    showAnswerArea("empty");
    els.sources.hidden = true;
    els.sourcesEmpty.hidden = false;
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
updateEngineChip();
try {
  store = await openStore();
} catch (err) {
  console.warn("IndexedDB unavailable; documents will not be saved between visits.", err);
  setStatus("This browser can't store data, so documents will be kept for this visit only.", "warn");
}
await refreshKnowledgeBase();
if (store && index.length) setStatus(`Restored ${index.length} chunks from this browser.`, "ok");
