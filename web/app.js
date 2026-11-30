import * as pdfjsLib from "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.min.mjs";
import { pipeline } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";
import { chunkPages, topK, buildPrompt } from "./rag.js";

pdfjsLib.GlobalWorkerOptions.workerSrc =
  "https://cdn.jsdelivr.net/npm/pdfjs-dist@4.10.38/build/pdf.worker.min.mjs";

const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
const GROQ_MODEL = "llama-3.3-70b-versatile";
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
  const pdf = await pdfjsLib.getDocument({ data: await file.arrayBuffer() }).promise;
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
    for (const [i, file] of files.entries()) {
      setStatus(`Reading ${file.name} (${i + 1}/${files.length})…`);
      pages.push(...(await readPdf(file)));
    }

    const chunks = chunkPages(pages);
    if (!chunks.length) {
      throw new Error("No text found. Scanned PDFs without a text layer are not supported.");
    }

    setStatus("Loading embedding model (first time only, about 25 MB)…");
    await getEmbedder();

    for (let i = 0; i < chunks.length; i += EMBED_BATCH) {
      setStatus(`Indexing ${Math.min(i + EMBED_BATCH, chunks.length)}/${chunks.length} chunks…`);
      const batch = chunks.slice(i, i + EMBED_BATCH);
      const vectors = await embed(batch.map((c) => c.text));
      batch.forEach((c, j) => (c.vector = vectors[j]));
    }

    index = chunks;
    setStatus(`Brain Updated! ${chunks.length} chunks indexed.`, "ok");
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

async function askGroq(apiKey, prompt) {
  const res = await fetch(GROQ_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({ model: GROQ_MODEL, messages: [{ role: "user", content: prompt }] }),
  });
  if (!res.ok) {
    let detail = "";
    try { detail = (await res.json()).error?.message ?? ""; } catch { /* non-JSON body */ }
    if (res.status === 401) throw new Error("Invalid Groq API key.");
    if (res.status === 429) throw new Error("Groq rate limit reached. Wait a moment and try again.");
    throw new Error(`Groq API error ${res.status}${detail ? `: ${detail}` : ""}`);
  }
  const data = await res.json();
  return data.choices[0].message.content;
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
  els.answer.textContent = "Thinking…";
  els.answer.className = "answer loading";
  els.answer.hidden = false;
  try {
    const [queryVec] = await embed([question]);
    const hits = topK(queryVec, index);
    const answer = await askGroq(apiKey, buildPrompt(question, hits.map((h) => h.chunk)));
    els.answer.textContent = answer;
    els.answer.className = "answer";
    renderSources(hits);
  } catch (err) {
    console.error(err);
    els.answer.hidden = true;
    showWarning(err.message, true);
  } finally {
    els.ask.disabled = false;
  }
});
