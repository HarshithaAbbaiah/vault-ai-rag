// Pure RAG helpers: no DOM, no network. Shared by the browser app and the Node tests.

export const CHUNK_SIZE = 1000;
export const CHUNK_OVERLAP = 200;
export const TOP_K = 4;

const SEPARATORS = ["\n\n", "\n", " ", ""];

/**
 * Recursive character splitter, same behaviour as LangChain's
 * RecursiveCharacterTextSplitter (chunk_size=1000, chunk_overlap=200).
 */
export function splitText(text, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP, separators = SEPARATORS) {
  let sep = separators[separators.length - 1];
  let rest = [];
  for (let i = 0; i < separators.length; i++) {
    const s = separators[i];
    if (s === "") { sep = s; rest = []; break; }
    if (text.includes(s)) { sep = s; rest = separators.slice(i + 1); break; }
  }

  const splits = sep === "" ? [...text] : text.split(sep);
  const chunks = [];
  let good = [];

  for (const piece of splits) {
    if (piece.length < size) {
      good.push(piece);
      continue;
    }
    if (good.length) { chunks.push(...mergeSplits(good, sep, size, overlap)); good = []; }
    if (rest.length) chunks.push(...splitText(piece, size, overlap, rest));
    else chunks.push(piece);
  }
  if (good.length) chunks.push(...mergeSplits(good, sep, size, overlap));
  return chunks;
}

function mergeSplits(splits, sep, size, overlap) {
  const docs = [];
  let current = [];
  let total = 0;
  const join = (parts) => parts.join(sep).trim();

  for (const piece of splits) {
    const len = piece.length;
    if (current.length && total + len + sep.length > size) {
      const doc = join(current);
      if (doc) docs.push(doc);
      // Drop from the front until we are within the overlap window and the next piece fits.
      while (total > overlap || (total > 0 && total + len + (current.length ? sep.length : 0) > size)) {
        total -= current[0].length + (current.length > 1 ? sep.length : 0);
        current.shift();
      }
    }
    current.push(piece);
    total += len + (current.length > 1 ? sep.length : 0);
  }
  const doc = join(current);
  if (doc) docs.push(doc);
  return docs;
}

/** Split page-level documents into chunks, keeping source metadata. */
export function chunkPages(pages, size = CHUNK_SIZE, overlap = CHUNK_OVERLAP) {
  const out = [];
  for (const page of pages) {
    for (const text of splitText(page.text, size, overlap)) {
      out.push({ text, source: page.source, page: page.page });
    }
  }
  return out;
}

/** Dot product. Embeddings are L2-normalised, so this is cosine similarity. */
export function dot(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i] * b[i];
  return s;
}

/** Return the k chunks most similar to the query vector, best first. */
export function topK(queryVec, chunks, k = TOP_K) {
  return chunks
    .map((chunk) => ({ chunk, score: dot(queryVec, chunk.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

export const NOT_FOUND = "I don't find that information in the internal documents.";

/**
 * Grounded-QA instructions with numbered sources so the model can cite them.
 *
 * "Answer ONLY from the context" on its own made gpt-oss refuse whenever the question's wording
 * didn't literally match the document (asked about "the first two weeks", the handbook says "the
 * first 30 calendar days"), and drop conditions (naming one approver where two are required).
 * Allowing conclusions that follow directly from the context fixes both while keeping refusals
 * for questions the documents don't cover.
 */
export function buildPrompt(question, contextChunks) {
  const context = contextChunks
    .map((c, i) => `[${i + 1}] (${c.source}, page ${c.page})\n${c.text}`)
    .join("\n\n");
  return `You are a corporate assistant. Answer the question using ONLY the provided context.
Use reasoning that follows directly from the context: for example, a rule covering "the first 30 days" also answers a question about "the first two weeks". Include every condition, exception and approval the context gives that applies.
If the context does not contain the information needed, say "${NOT_FOUND}" Do not use outside knowledge.
Cite the sources you used with their numbers in square brackets, for example [1] or [2][3].

<context>
${context}
</context>

Question: ${question}`;
}

/**
 * Rewrite citation styles other models use into "[n]". gpt-oss writes "【1】", sometimes with a
 * label ("【1†source】") or several numbers ("【1, 2】").
 */
export function normalizeCitations(text) {
  return text.replace(/【\s*(\d+(?:\s*[,，]\s*\d+)*)\s*(?:†[^】]*)?】/g, (_, nums) => `[${nums.replace(/，/g, ",")}]`);
}

/** Source numbers (1..max) cited in an answer, e.g. "[1]", "[2][3]" or "[1, 4]". Sorted, unique. */
export function parseCitations(text, max) {
  const found = new Set();
  for (const m of normalizeCitations(text).matchAll(/\[(\d+(?:\s*,\s*\d+)*)\]/g)) {
    for (const n of m[1].split(",").map(Number)) if (n >= 1 && n <= max) found.add(n);
  }
  return [...found].sort((a, b) => a - b);
}
