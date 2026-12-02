// Hybrid retrieval: dense vectors + BM25 keywords, fused with Reciprocal Rank Fusion,
// then diversified with Maximal Marginal Relevance. Pure functions, unit tested.
import { dot } from "./rag.js";

const STOPWORDS = new Set(
  ("a an and are as at be by did do does for from how i in is it its me my of on or our that the their " +
    "this to was we were what when where which who why will with you your").split(" "),
);

export function tokenize(text) {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((t) => !STOPWORDS.has(t));
}

export class BM25 {
  constructor(docsTokens, { k1 = 1.5, b = 0.75 } = {}) {
    this.k1 = k1;
    this.b = b;
    this.N = docsTokens.length;
    this.lengths = docsTokens.map((t) => t.length);
    this.avgdl = this.lengths.reduce((a, c) => a + c, 0) / (this.N || 1);
    this.tfs = docsTokens.map((tokens) => {
      const tf = new Map();
      for (const t of tokens) tf.set(t, (tf.get(t) ?? 0) + 1);
      return tf;
    });
    this.df = new Map();
    for (const tf of this.tfs) for (const t of tf.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
  }

  idf(term) {
    const df = this.df.get(term) ?? 0;
    return Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
  }

  /** Documents containing at least one query term: [{ index, score }], best first. */
  search(queryTokens) {
    const terms = [...new Set(queryTokens)].filter((t) => this.df.has(t));
    if (!terms.length) return [];
    const results = [];
    for (let i = 0; i < this.N; i++) {
      const tf = this.tfs[i];
      let score = 0;
      for (const t of terms) {
        const f = tf.get(t);
        if (!f) continue;
        const norm = this.k1 * (1 - this.b + (this.b * this.lengths[i]) / this.avgdl);
        score += this.idf(t) * ((f * (this.k1 + 1)) / (f + norm));
      }
      if (score > 0) results.push({ index: i, score });
    }
    return results.sort((a, b) => b.score - a.score);
  }
}

/** Reciprocal Rank Fusion of several rankings (arrays of item indices, best first). */
export function rrf(rankings, k = 60) {
  const scores = new Map();
  for (const ranking of rankings) {
    ranking.forEach((index, rank) => scores.set(index, (scores.get(index) ?? 0) + 1 / (k + rank + 1)));
  }
  return [...scores].map(([index, score]) => ({ index, score })).sort((a, b) => b.score - a.score);
}

/**
 * Maximal Marginal Relevance: pick k candidates balancing relevance against similarity to those
 * already picked. Relevance is `candidate.relevance` if present, else cosine similarity to the query.
 */
export function mmr(queryVec, candidates, k, lambda = 0.7) {
  const rel = candidates.map((c) => c.relevance ?? dot(queryVec, c.vector));
  const picked = [];
  const remaining = candidates.map((_, i) => i);
  while (picked.length < k && remaining.length) {
    let best = -1;
    let bestScore = -Infinity;
    for (const i of remaining) {
      const redundancy = picked.length ? Math.max(...picked.map((p) => dot(candidates[i].vector, candidates[p].vector))) : 0;
      const score = lambda * rel[i] - (1 - lambda) * redundancy;
      if (score > bestScore) { bestScore = score; best = i; }
    }
    picked.push(best);
    remaining.splice(remaining.indexOf(best), 1);
  }
  return picked.map((i) => candidates[i]);
}

/**
 * Relevance for MMR from fused results (sorted best first): min-max scaled to 1 (best) .. 0 (worst).
 * Raw RRF scores, 1/(60 + rank), are nearly flat (ranks 1 and 9 differ by ~12%), which let MMR's
 * redundancy penalty outweigh relevance and drop an answer's overlapping neighbour in favour of
 * unrelated passages.
 */
export function fusedRelevance(fused) {
  const max = fused[0].score;
  const min = fused.at(-1).score;
  return fused.map(({ score }) => (max === min ? 1 : (score - min) / (max - min)));
}

/**
 * Top-k chunks for a question. Returns [{ chunk, score }] where score is the cosine similarity
 * between the question and the chunk (for display).
 */
export function hybridSearch({ queryVec, queryText, chunks, bm25, k = 4, depth = 30, pool = 20, lambda = 0.8 }) {
  if (!chunks.length) return [];
  const dense = chunks
    .map((c, index) => ({ index, score: dot(queryVec, c.vector) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, depth)
    .map((r) => r.index);
  const keyword = bm25.search(tokenize(queryText)).slice(0, depth).map((r) => r.index);
  const fused = rrf([dense, keyword]).slice(0, pool);
  const relevance = fusedRelevance(fused);
  const candidates = fused.map(({ index }, i) => ({ index, vector: chunks[index].vector, relevance: relevance[i] }));
  return mmr(queryVec, candidates, k, lambda).map(({ index }) => ({
    chunk: chunks[index],
    score: dot(queryVec, chunks[index].vector),
  }));
}
