# 🔒 VaultAI | Secure Enterprise RAG System

[![Deploy to GitHub Pages](https://github.com/HarshithaAbbaiah/vault-ai-rag/actions/workflows/pages.yml/badge.svg)](https://github.com/HarshithaAbbaiah/vault-ai-rag/actions/workflows/pages.yml)
![Runs in the browser](https://img.shields.io/badge/Runs_in-Browser-yellow?style=flat&logo=javascript)
![Model](https://img.shields.io/badge/AI_Model-GPT--OSS_120B-purple?style=flat)
![Hosting](https://img.shields.io/badge/Hosting-Free-success)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **Ask questions about your PDFs and get answers with sources, while the documents stay in your browser.**

**Live app:** https://harshithaabbaiah.github.io/vault-ai-rag/

![VaultAI answering a question from an uploaded policy PDF, with the cited passage highlighted](docs/screenshot.png)

## ✨ Features

- **Private by design:** PDFs are read, indexed and stored in your browser. They are never uploaded.
- **Answers with sources:** every answer cites the file and page it came from, and says so when the documents don't contain the answer.
- **No sign-up, no API key:** open the page, drop in PDFs, ask.
- **Follow-up questions:** ask "And for international trips?" and it knows what you mean from the conversation.
- **Measured quality:** 98% of answers correct on a 48-question evaluation set, with no made-up answers (see below).
- **Remembers your documents:** the knowledge base stays in your browser between visits until you delete it.
- **Free to run:** a static site on GitHub Pages; no server to maintain.

## 🧭 How It Works

1. **Read.** Your PDFs are turned into text in the browser and split into short passages.
2. **Index.** A small AI model, running in your browser, turns each passage into a vector (a list of numbers that captures its meaning) and saves it on your device.
3. **Ask.** Your question is matched against the passages by meaning and by keywords. The 4 best passages and the question are sent to the language model, which writes an answer that cites them.

Only step 3 uses the internet: **the question and those few passages** go to the model. The full documents never leave your device.

```mermaid
flowchart LR
    subgraph Browser["Your browser"]
        PDF["PDF upload"] --> Parse["Extract text<br/>pdf.js"]
        Parse --> Chunk["Split into passages"]
        Chunk --> Embed["Embed passages<br/>all-MiniLM-L6-v2"]
        Embed --> Store[("Saved on device<br/>IndexedDB")]
        Q["Question"] --> Search["Find best passages<br/>meaning + keywords"]
        Store --> Search
        Answer["Answer with<br/>linked citations"]
    end
    Search -- "question + 4 passages" --> Worker["VaultAI proxy<br/>Cloudflare Worker"]
    Worker --> Groq["Language model<br/>Groq · gpt-oss-120b"]
    Groq -- "streamed answer" --> Worker
    Worker -- "streamed answer" --> Answer
```

## 🌟 Project Overview

### The Problem
Enterprises sit on mountains of valuable internal data (contracts, policies, technical manuals) but are blocked from using modern Generative AI tools like ChatGPT because of **data privacy risks**. Uploading sensitive corporate IP to public cloud models can violate compliance standards (GDPR, HIPAA, SOC 2), leaving employees to search thousands of PDF pages by hand.

### The Objective
Build a **secure, deployable RAG (Retrieval-Augmented Generation) pipeline** that lets users "chat" with their internal documents under strict privacy constraints:
1. **Zero Training:** data must not be used to train external models.
2. **Local Storage:** the document collection and its index stay on the user's device. Only the passages needed to answer a question are sent to the model, never whole documents.
3. **Verifiability:** answers cite their sources so they can be checked, which guards against made-up answers.

### The Technical Solution
The whole pipeline runs **inside the browser**, served as a static site, so there is no application server.

- **Ingestion:** `pdf.js` extracts the text, removes repeated page headers and footers, and splits it into passages of 1,000 characters with a 200-character overlap.
- **Embeddings:** `all-MiniLM-L6-v2` runs in the browser via `transformers.js`, on the GPU (WebGPU) where available, otherwise on the CPU (WebAssembly) across several background workers so the page never freezes.
- **Storage:** documents and embeddings are kept in IndexedDB, the browser's built-in database.
- **Retrieval:** hybrid search combines meaning-based matching (vector similarity) with keyword matching (BM25). The two rankings are merged with Reciprocal Rank Fusion, then Maximal Marginal Relevance picks 4 passages that are relevant but not repetitive.
- **Answering:** Groq runs **OpenAI gpt-oss-120b**, an open-weight model, and streams the answer back word by word. (It replaced Llama 3.3 70B, which Groq retired in August 2026.)
- **Key protection:** requests go through a small Cloudflare Worker ([`worker/`](worker/README.md)) that holds the Groq API key as a secret. It only accepts requests from this site and limits each visitor to 10 questions a minute. The key is never in the browser or this repository.

### The Outcome
- **Speed:** retrieval takes milliseconds, and answers usually start appearing within a couple of seconds.
- **Accuracy:** the prompt allows answers only from the documents, with numbered citations linked to the source file and page.
- **Security:** all code, fonts and the embedding model are served from the site itself (the model is pinned and checked by SHA-256). A Content-Security-Policy blocks network calls to anywhere except the VaultAI proxy, and answers are displayed as sanitised Markdown.
- **Zero cost:** free hosting, with tests and deployment automated by GitHub Actions.

## 📊 Measured Quality

Answer quality is measured on an [evaluation set](eval/README.md) of 48 questions about three policy documents, including follow-ups and questions the documents can't answer. Latest run ([full results](eval/RESULTS.md)):

| Metric | Result |
|---|---|
| Answers correct | **98%** (47/48) |
| Right passage retrieved (top 4) | 98% (41/42) |
| Questions with no answer in the documents, correctly refused | 100% (6/6) |
| Made-up answers | 0 |
| Correct answers citing the right passage | 100% |

Building the set found and fixed three real problems: page footers polluting search results, the search step discarding the right passage (retrieval 87% → 100%), and the model answering about one company from another company's document. CI re-checks retrieval on every push and fails below 95%.

## 🧰 Tech Stack

| Layer | Tool | Cost |
|---|---|---|
| Hosting | GitHub Pages | Free (public repository) |
| CI/CD | GitHub Actions | Free (public repository) |
| Build | Vite | Free, open source |
| PDF parsing | pdf.js | Free, open source |
| Embeddings | transformers.js + all-MiniLM-L6-v2 | Free, runs in the browser |
| Storage | IndexedDB | Built into the browser |
| Answer rendering | marked + DOMPurify | Free, open source |
| Language model | Groq API (gpt-oss-120b) | Free tier, with daily and per-minute limits |
| Key proxy | Cloudflare Workers | Free tier (100,000 requests a day) |
| Testing | Node test runner + Playwright | Free, open source |

## 💻 Running Locally

You need [Node.js 22 or newer](https://nodejs.org).

```bash
git clone https://github.com/HarshithaAbbaiah/vault-ai-rag.git
cd vault-ai-rag
npm install
npm run dev
```

Open http://localhost:5173, upload PDFs, click **Ingest Knowledge**, and ask a question. The first run downloads the ~25 MB embedding model once; after that it's cached. Local runs use the same deployed proxy (set in [`web/config.js`](web/config.js)), so no key is needed here either.

| Command | What it does |
|---|---|
| `npm run dev` | Start the development server with live reload |
| `npm run build` | Build the production site into `dist/` |
| `npm run preview` | Serve the production build at http://localhost:8000 |
| `npm test` | Run the unit tests |
| `npm run test:e2e` | Run the browser tests against `dist/` (first run `npx playwright install chromium`) |
| `npm run check` | Run everything CI runs: unit tests, build, browser tests |
| `npm run eval:retrieval` | Measure retrieval on the evaluation set (offline, seconds) |
| `npm run eval` | Full evaluation with live answers (~6 minutes) |

## 🚀 Deployment

Pushing to `main` deploys the site automatically. The [workflow](.github/workflows/pages.yml) runs the unit tests, builds the site, runs the browser tests and only then publishes it. Pull requests run the same checks without deploying.

First-time setup for a fork:
1. In **Settings → Pages**, set **Source** to **GitHub Actions**.
2. Deploy your own Groq proxy and put its URL in `web/config.js`. See [worker/README.md](worker/README.md).

## 📁 Project Structure

```
web/                 The app (a static site built with Vite)
  index.html           Page layout
  style.css            Styles
  app.js               Ties it together: upload, ask, display
  pdftext.js           PDF text clean-up (header and footer removal)
  rag.js               Splitting into passages, the prompt, citations
  retrieval.js         Hybrid search
  embedder.js          Pool of background workers for embeddings
  embed.worker.js      Runs the embedding model off the main thread
  store.js             Saves the knowledge base in IndexedDB
  groq.js              Talks to the proxy: streaming, retries, cancel
  render.js            Safe Markdown display with clickable citations
  config.js            The proxy URL
eval/                Evaluation set: documents, questions, scoring, results
worker/              Cloudflare Worker that holds the Groq key
scripts/             Downloads and verifies the model at build time
tests/               Unit tests
tests/e2e/           Browser tests (Playwright)
docs/                Images used in this README
```

## 📄 License

[MIT](LICENSE) © Harshitha A

**Created by:** Harshitha A | [LinkedIn](https://www.linkedin.com/in/harshitha-abbaiah/)
