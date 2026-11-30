import * as pdfjsLib from "pdfjs-dist";
import pdfWorkerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { pipeline, env } from "@huggingface/transformers";
import { chunkPages, topK, buildPrompt } from "./rag.js";
import { askGroq } from "./groq.js";

// All libraries, the model and the WebAssembly runtime are served from this site; nothing from a CDN.
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
env.allowRemoteModels = false;
env.allowLocalModels = true;
env.localModelPath = new URL("models/", document.baseURI).href;
env.backends.onnx.wasm.wasmPaths = new URL("ort/", document.baseURI).href;

const EMBED_MODEL = "Xenova/all-MiniLM-L6-v2"; // same model as the Python version, in ONNX form
const EMBED_BATCH = 16;
const KEY_STORAGE = "vaultai.groqKey";

const $ = (id) => document.getElementById(id);
const els = {
  apiKey: $("api-key"),
  remember: $("remember-key"),
  files: $("files"),
  ingest: $("ingest"),
  status: $("ingest-status"),
  form: $("ask-form"),
  question: $("question"),
  ask: $("ask"),
  cancel: $("cancel"),
  warning: $("warning"),
  answer: $("answer"),
  sources: $("sources"),
  sourcesList: $("sources-list"),
};

// The in-memory "brain": [{ text, source, page, vector }]. Lives only in this tab.
let index = null;
let embedderPromise = null;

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

// ---------- Ingestion ----------
els.files.addEventListener("change", () => {
  els.ingest.disabled = els.files.files.length === 0;
});

function setStatus(text, kind = "info") {
  els.status.textContent = text;
  els.status.className = `status ${kind}`;
}

function getEmbedder() {
  embedderPromise ??= pipeline("feature-extraction", EMBED_MODEL, { dtype: "q8" });
  return embedderPromise;
}

async function embed(texts) {
  const extractor = await getEmbedder();
  const output = await extractor(texts, { pooling: "mean", normalize: true });
  return output.tolist();
}

async function readPdf(file) {
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer(), isEvalSupported: false }).promise;
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const content = await (await pdf.getPage(n)).getTextContent();
    const text = content.items.map((it) => it.str + (it.hasEOL ? "\n" : "")).join("");
    pages.push({ text, source: file.name, page: n });
  }
  await pdf.destroy();
  return pages;
}

els.ingest.addEventListener("click", async () => {
  const files = [...els.files.files];
  if (!files.length) return;
  els.ingest.disabled = true;
  try {
    const pages = [];
    const failed = [];
    for (const [i, file] of files.entries()) {
      setStatus(`Reading ${file.name} (${i + 1}/${files.length})…`);
      try {
        const filePages = await readPdf(file);
        if (!filePages.some((p) => p.text.trim())) throw new Error("no text layer (scanned PDF?)");
        pages.push(...filePages);
      } catch (err) {
        console.error(file.name, err);
        failed.push(`${file.name}: ${err.name === "PasswordException" ? "password-protected" : err.message}`);
      }
    }

    const chunks = chunkPages(pages);
    if (!chunks.length) {
      throw new Error(`No readable text in the selected files.${failed.length ? ` ${failed.join("; ")}` : ""}`);
    }

    setStatus("Loading embedding model…");
    await getEmbedder();

    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      setStatus(`Indexing ${Math.min(i + EMBED_BATCH, chunks.length)}/${chunks.length} chunks…`);
      const batch = chunks.slice(i, i + EMBED_BATCH);
      const vectors = await embed(batch.map((c) => c.text));
      batch.forEach((c, j) => (c.vector = vectors[j]));
    }

    index = chunks;
    if (failed.length) {
      setStatus(`Brain Updated! ${chunks.length} chunks indexed. Skipped ${failed.length} file(s): ${failed.join("; ")}`, "warn");
    } else {
      setStatus(`Brain Updated! ${chunks.length} chunks indexed.`, "ok");
    }
  } catch (err) {
    console.error(err);
    setStatus(`Ingestion failed: ${err.message}`, "error");
  } finally {
    els.ingest.disabled = els.files.files.length === 0;
  }
});

// ---------- Question answering ----------
function showWarning(text, isError = false) {
  els.warning.textContent = text;
  els.warning.className = isError ? "warning error" : "warning";
  els.warning.hidden = false;
}

function renderSources(hits) {
  els.sourcesList.replaceChildren(
    ...hits.map(({ chunk }) => {
      const div = document.createElement("div");
      div.className = "source";
      const h = document.createElement("h3");
      h.textContent = `📄 Source: ${chunk.source}, page ${chunk.page}`;
      const p = document.createElement("p");
      p.textContent = chunk.text;
      div.append(h, p);
      return div;
    }),
  );
  els.sources.hidden = false;
}

els.form.addEventListener("submit", async (e) => {
  e.preventDefault();
  const question = els.question.value.trim();
  if (!question) return;

  els.warning.hidden = true;
  els.answer.hidden = true;
  els.sources.hidden = true;

  if (!index) return showWarning("Please upload documents to build the brain.");
  const apiKey = els.apiKey.value.trim();
  if (!apiKey) return showWarning("Please enter your Groq API key in the sidebar.");

  els.ask.disabled = true;
  els.cancel.hidden = false;
  els.answer.textContent = "Thinking…";
  els.answer.className = "answer loading";
  els.answer.hidden = false;
  pending = new AbortController();
  try {
    const [queryVec] = await embed([question]);
    const hits = topK(queryVec, index);
    const answer = await askGroq({
      apiKey,
      prompt: buildPrompt(question, hits.map((h) => h.chunk)),
      signal: pending.signal,
    });
    els.answer.textContent = answer;
    els.answer.className = "answer";
    renderSources(hits);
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

let pending = null;
els.cancel.addEventListener("click", () => pending?.abort());
