# Evaluation

A fixed set of questions with known answers, used to measure VaultAI's quality with numbers
instead of impressions. **Latest results: [RESULTS.md](RESULTS.md).**

## What's in it

| File | Purpose |
|---|---|
| `docs/` | The three documents the questions are about (committed, so every run reads the same files) |
| `sources/` | HTML sources for the two fictional Helix documents; `make-docs.mjs` renders them to PDF |
| `questions.json` | 48 questions with expected answers |
| `score.js` | The scoring rules (unit tested in `tests/eval-score.test.mjs`) |
| `run.mjs` | Indexes the documents, runs retrieval and answering, scores, writes `RESULTS.md` |

The documents are the Northstar employee handbook (1 page) and two fictional Helix Systems
policies written for this set: IT security (4 pages) and travel and expenses (3 pages). Both Helix
documents have running headers and footers, and the two companies have conflicting rules
(expense deadlines of 15 vs 30 days), so the set also tests header removal and whether answers
come from the right company's document.

## Question types

| Type | Count | What it tests |
|---|---|---|
| fact | 18 | A single number, name or rule |
| multi-condition | 9 | Answers that need every condition (e.g. both approvers) |
| inference | 6 | Wording that differs from the document ("Pune" → "other Indian cities") |
| follow-up | 9 | Questions that only make sense with the previous turn ("And at Helix?") |
| unanswerable | 6 | Questions the documents don't answer; the correct response is "not found" |

## How a question is scored

- **Retrieval:** correct when one of the 4 passages sent to the model contains the question's
  `evidence` (text copied from the document). Also reported as mean reciprocal rank.
- **Answer:** correct when it contains at least one alternative from every `expect` group,
  isn't a refusal, and contains nothing from `reject` (a wrong alternative that shows a follow-up
  was misunderstood). Numbers match whole, so "5" doesn't match "15".
- **Unanswerable:** correct only when the answer is the app's "not found" sentence.
- **Citations:** for correct answers, whether a cited passage contains the evidence.

The runner uses the app's own code (pdf.js extraction, header stripping, chunking, the same
embedding model, hybrid search and prompt), so the numbers describe what users get.

## Running it

```bash
npm run assets            # once: downloads the embedding model
npm run eval:retrieval    # retrieval only: offline, deterministic, a few seconds
npm run eval              # retrieval + answers through the live proxy (~6 minutes)
node eval/run.mjs --only=N05,F08        # a subset
node eval/run.mjs --only=F01,F02 --no-history   # follow-ups without the conversation
```

CI runs the retrieval evaluation on every push and fails if the hit rate drops below 95%.
Answer evaluation isn't run in CI: it needs the live model and its rate limit.

## What the set found

Building it surfaced three real problems, all fixed:

| Problem | Fix | Effect |
|---|---|---|
| Footers like "IT-SEC-004 · Page 2 of 4" weren't stripped, so they polluted every passage | Ignore numbers on edge lines that end in a page number | Clean passages |
| The right passage was dropped for overlapping a neighbour: MMR got nearly flat relevance scores | Min-max scale fused scores; MMR λ 0.7 → 0.8 | Retrieval hit rate 87% → 100% on the first 39 questions |
| Asked about Helix's annual leave, the model answered with Northstar's | Prompt: when a question names an organisation, use only that source | Made-up answers 1 → 0 |

Follow-up support measured on the 9 follow-ups: 8/9 correct with the conversation, 7/9 without.

**Known miss, F08** ("And at Helix?" after a Northstar question): searching with the previous
question plus the follow-up ranks the Helix passage 5th, just outside the 4 sent to the model, so
the app answers "not found" (honest, not wrong). The standard fix is to have the model rewrite a
follow-up into a standalone question before searching; it costs an extra model call per
follow-up, so it was left as a next step.

## Caveats

- 48 questions over 3 short documents is a small set: treat the numbers as a regression check,
  not a benchmark.
- The MMR weight (λ = 0.8) was chosen while looking at this set, so retrieval results on it are
  somewhat optimistic.
- Answers from the language model vary slightly between runs.
