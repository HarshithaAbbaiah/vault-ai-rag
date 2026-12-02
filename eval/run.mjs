// VaultAI evaluation: measures retrieval and answer quality on eval/questions.json.
//
//   npm run eval                    retrieval + answers (calls the live proxy, ~7 s per question)
//   npm run eval:retrieval          retrieval only: offline, deterministic, a few seconds
//   node eval/run.mjs --only=N05,T03   a subset
//
// It uses the app's own code (pdf.js extraction, header stripping, chunking, the same embedding
// model, hybrid search and prompt), so the numbers describe what users actually get.
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import { pipeline, env } from "@huggingface/transformers";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { joinTextItems, stripRepeatedLines } from "../web/pdftext.js";
import * as rag from "../web/rag.js";
import { BM25, tokenize, hybridSearch } from "../web/retrieval.js";
import { PROXY_URL } from "../web/config.js";
import { evidenceRank, gradeAnswer, containsEvidence } from "./score.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v]) => [k, v ?? true]));
const retrievalOnly = !!args["retrieval-only"];
const delayMs = Number(args.delay ?? 7000); // the proxy allows 10 questions a minute
const failUnder = args["fail-under"] ? Number(args["fail-under"]) : null;
const only = args.only ? new Set(String(args.only).split(",")) : null;
// --no-history hides the conversation from follow-ups, to measure what follow-up support adds.
const useHistory = !args["no-history"];
const { buildPrompt, chunkPages, parseCitations, TOP_K } = rag;
// Follow-up support: the app builds the search query from the conversation when it can.
const retrievalQuery = rag.retrievalQuery ?? ((question) => question);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pct = (n, d) => (d ? `${((100 * n) / d).toFixed(0)}%` : "n/a");

// ---------- Index the documents exactly as the app does ----------
async function readPdf(path, source) {
  const task = pdfjs.getDocument({ data: new Uint8Array(await readFile(path)), verbosity: 0 });
  try {
    const pdf = await task.promise;
    const pages = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      pages.push({ text: joinTextItems((await (await pdf.getPage(n)).getTextContent()).items), source, page: n });
    }
    return stripRepeatedLines(pages);
  } finally {
    await task.destroy();
  }
}

env.allowRemoteModels = false;
env.localModelPath = join(root, "web", "public", "models") + "/";
const extractor = await pipeline("feature-extraction", "Xenova/all-MiniLM-L6-v2", { dtype: "q8" }).catch((e) => {
  console.error("Could not load the embedding model. Run `npm run assets` first.\n", e.message);
  process.exit(1);
});
const embed = async (texts) => (await extractor(texts, { pooling: "mean", normalize: true })).tolist();

const docsDir = join(root, "eval", "docs");
let chunks = [];
for (const file of (await readdir(docsDir)).filter((f) => f.endsWith(".pdf")).sort()) {
  chunks.push(...chunkPages(await readPdf(join(docsDir, file), file)));
}
const vectors = await embed(chunks.map((c) => c.text));
chunks = chunks.map((c, i) => ({ ...c, vector: vectors[i] }));
const bm25 = new BM25(chunks.map((c) => tokenize(c.text)));
console.log(`Indexed ${chunks.length} passages from ${new Set(chunks.map((c) => c.source)).size} documents.`);

async function search(queryText) {
  const [queryVec] = await embed([queryText]);
  return hybridSearch({ queryVec, queryText, chunks, bm25, k: TOP_K });
}

// ---------- Ask the proxy ----------
async function ask(prompt) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(PROXY_URL, {
      method: "POST",
      // The proxy only serves allowed origins; this is one of them (local development).
      headers: { "Content-Type": "application/json", Origin: "http://localhost:5173" },
      body: JSON.stringify({ prompt }),
    });
    if (res.status === 429 && attempt < 4) {
      const wait = Math.max(Number(res.headers.get("retry-after")) || 0, 10) * 1000;
      process.stdout.write(` (rate limited, waiting ${wait / 1000}s)`);
      await sleep(wait);
      continue;
    }
    const body = await res.json();
    if (!res.ok) throw new Error(`proxy ${res.status}: ${body.error?.message ?? "error"}`);
    return body.choices[0].message.content;
  }
}

// ---------- Run ----------
const { questions } = JSON.parse(await readFile(join(root, "eval", "questions.json"), "utf8"));
const selected = questions.filter((q) => !only || only.has(q.id));
const results = [];

for (const [i, q] of selected.entries()) {
  const history = useHistory ? q.history ?? [] : [];
  const hits = await search(retrievalQuery(q.question, history));
  const r = { id: q.id, type: q.type, question: q.question };
  if (q.evidence) {
    r.rank = evidenceRank(hits, q.evidence);
    if (history.length) r.rankWithoutHistory = evidenceRank(await search(q.question), q.evidence);
  }
  if (!retrievalOnly) {
    if (i) await sleep(delayMs);
    process.stdout.write(`${q.id} `);
    try {
      r.answer = await ask(buildPrompt(q.question, hits.map((h) => h.chunk), history));
      Object.assign(r, gradeAnswer(q, r.answer));
      if (q.evidence && r.correct) {
        const cited = parseCitations(r.answer, hits.length);
        r.citedEvidence = cited.some((n) => containsEvidence(hits[n - 1].chunk.text, q.evidence));
      }
    } catch (e) {
      r.error = e.message;
      r.correct = false;
    }
    console.log(r.error ? `error: ${r.error}` : r.correct ? "ok" : "WRONG");
  }
  results.push(r);
}

// ---------- Summarise ----------
const answerable = results.filter((r) => r.rank !== undefined);
const hit = answerable.filter((r) => r.rank > 0).length;
const mrr = answerable.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / (answerable.length || 1);
const followUps = results.filter((r) => r.rankWithoutHistory !== undefined);

const summary = {
  date: new Date().toISOString().slice(0, 10),
  model: "openai/gpt-oss-120b (via proxy)",
  passages: chunks.length,
  questions: results.length,
  retrieval: {
    hitAt4: hit / (answerable.length || 1),
    mrr,
    followUpHitWithHistory: followUps.filter((r) => r.rank > 0).length / (followUps.length || 1),
    followUpHitWithoutHistory: followUps.filter((r) => r.rankWithoutHistory > 0).length / (followUps.length || 1),
  },
};

const lines = [
  "# VaultAI Evaluation Results",
  "",
  `Run on ${summary.date} over ${results.length} questions and ${chunks.length} passages from 3 documents. Generated by \`eval/run.mjs\`; see [eval/README.md](README.md).`,
  "",
  "## Retrieval",
  "",
  "| Metric | Result |",
  "|---|---|",
  `| Right passage in the top ${TOP_K} (hit rate) | **${pct(hit, answerable.length)}** (${hit}/${answerable.length}) |`,
  `| Mean reciprocal rank | ${mrr.toFixed(2)} |`,
];
if (followUps.length) {
  lines.push(`| Follow-ups: right passage found, using the conversation | ${pct(followUps.filter((r) => r.rank > 0).length, followUps.length)} |`);
  lines.push(`| Follow-ups: right passage found, question alone | ${pct(followUps.filter((r) => r.rankWithoutHistory > 0).length, followUps.length)} |`);
}

if (!retrievalOnly) {
  const correct = results.filter((r) => r.correct).length;
  const ans = results.filter((r) => r.type !== "unanswerable");
  const unans = results.filter((r) => r.type === "unanswerable");
  const correctAns = ans.filter((r) => r.correct);
  const types = ["fact", "multi-condition", "inference", "follow-up", "unanswerable"];
  summary.answers = {
    accuracy: correct / results.length,
    answerableAccuracy: correctAns.length / (ans.length || 1),
    correctRefusals: unans.filter((r) => r.correct).length / (unans.length || 1),
    falseRefusals: ans.filter((r) => r.falseRefusal).length,
    madeUpAnswers: unans.filter((r) => r.madeUp).length,
    citationAccuracy: correctAns.filter((r) => r.citedEvidence).length / (correctAns.length || 1),
    byType: Object.fromEntries(types.map((t) => {
      const of = results.filter((r) => r.type === t);
      return [t, { correct: of.filter((r) => r.correct).length, total: of.length }];
    })),
  };
  lines.push(
    "",
    "## Answers",
    "",
    "| Metric | Result |",
    "|---|---|",
    `| Overall accuracy | **${pct(correct, results.length)}** (${correct}/${results.length}) |`,
    `| Answerable questions answered correctly | ${pct(correctAns.length, ans.length)} (${correctAns.length}/${ans.length}) |`,
    `| Unanswerable questions correctly refused | ${pct(unans.filter((r) => r.correct).length, unans.length)} (${unans.filter((r) => r.correct).length}/${unans.length}) |`,
    `| Made-up answers to unanswerable questions | ${summary.answers.madeUpAnswers} |`,
    `| False "not found" on answerable questions | ${summary.answers.falseRefusals} |`,
    `| Correct answers citing the right passage | ${pct(correctAns.filter((r) => r.citedEvidence).length, correctAns.length)} |`,
    "",
    "| Question type | Correct |",
    "|---|---|",
    ...types.map((t) => `| ${t} | ${summary.answers.byType[t].correct}/${summary.answers.byType[t].total} |`),
  );
}

const misses = results.filter((r) => r.rank === 0 || r.correct === false);
if (misses.length) {
  lines.push("", "## Misses", "", "| ID | Question | Problem |", "|---|---|---|");
  for (const r of misses) {
    const problem = [
      r.rank === 0 ? "passage not retrieved" : null,
      r.error ? `error: ${r.error}` : null,
      r.correct === false && !r.error ? (r.falseRefusal ? "false \"not found\"" : r.madeUp ? "answered an unanswerable question" : "answer missing expected facts") : null,
    ].filter(Boolean).join("; ");
    const answer = r.answer ? `<br>_${r.answer.replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, 160)}_` : "";
    lines.push(`| ${r.id} | ${r.question.replace(/\|/g, "\\|")} | ${problem}${answer} |`);
  }
}

const outDir = join(root, "eval", "results");
await mkdir(outDir, { recursive: true });
const full = !retrievalOnly && !only && useHistory;
await writeFile(join(outDir, retrievalOnly ? "retrieval.json" : full ? "latest.json" : useHistory ? "partial.json" : "no-history.json"), JSON.stringify({ summary, results }, null, 2) + "\n");
if (full) await writeFile(join(root, "eval", "RESULTS.md"), lines.join("\n") + "\n");
console.log("\n" + lines.join("\n"));

if (failUnder !== null && summary.retrieval.hitAt4 < failUnder) {
  console.error(`\nRetrieval hit rate ${pct(hit, answerable.length)} is below the required ${failUnder * 100}%.`);
  process.exit(1);
}
