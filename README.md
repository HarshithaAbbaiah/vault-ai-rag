# 🔒 VaultAI | Secure Enterprise RAG System

[![Deploy to GitHub Pages](https://github.com/HarshithaAbbaiah/vault-ai-rag/actions/workflows/pages.yml/badge.svg)](https://github.com/HarshithaAbbaiah/vault-ai-rag/actions/workflows/pages.yml)
![Runs in the browser](https://img.shields.io/badge/Runs_in-Browser-yellow?style=flat&logo=javascript)
![Model](https://img.shields.io/badge/AI_Model-GPT--OSS_120B-purple?style=flat)
![Hosting](https://img.shields.io/badge/Hosting-Free-success)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

> **A privacy-first Retrieval-Augmented Generation (RAG) engine for secure, local-first document analysis.**

**Live app:** https://harshithaabbaiah.github.io/vault-ai-rag/

![VaultAI answering a question from an uploaded policy PDF, with the cited passage highlighted](docs/screenshot.png)

## 🌟 Project Overview

### The Problem
Enterprises sit on mountains of valuable internal data (contracts, policies, technical manuals) but are blocked from using modern Generative AI tools like ChatGPT due to severe **data privacy risks**. Uploading sensitive corporate IP to public cloud models violates compliance standards (GDPR, HIPAA, SOC2), leaving employees to manually search through thousands of PDF pages.

### The Objective
Engineer a **secure, deployable RAG pipeline** that lets users "chat" with their internal documents under strict privacy constraints:
1. **Zero Training:** Data must not be used to train external models.
2. **Local Storage:** The document corpus must never leave the secure hosting environment.
3. **Verifiability:** AI answers must cite specific sources to prevent hallucinations.

### The Technical Solution
VaultAI uses a **hybrid local-cloud strategy**. The whole pipeline runs **inside the user's browser** and is served as a static site from GitHub Pages, so there is no application server to run or pay for:

* **Ingestion:** `pdf.js` extracts text from multi-page PDFs, strips repeated headers and footers, and chunks it (1000 characters, 200 overlap) with a recursive character splitter.
* **Local vectorization:** `all-MiniLM-L6-v2` embeddings run **in the browser** through `transformers.js` (WebGPU, or WebAssembly in a pool of Web Workers). Document text never touches an external API.
* **Persistent knowledge base:** documents and their embeddings are stored in IndexedDB, in the visitor's own browser.
* **Hybrid retrieval:** dense vector similarity and BM25 keyword search, fused with Reciprocal Rank Fusion and diversified with Maximal Marginal Relevance (top 4 passages).
* **Inference:** **Groq's LPU** API running **OpenAI gpt-oss-120b** (open-weight), streamed token by token. It replaced Llama 3.3 70B when Groq retired that model in August 2026.
    * *Only the retrieved passages* are sent to the model, never the full document.
    * *No key needed:* questions go through a small free Cloudflare Worker ([`worker/`](worker/README.md)) that holds the Groq key as a secret, with an origin allowlist and a per-visitor rate limit. The key is never in the browser or the repository.

### The Outcome
* **Performance:** answers in about a second, with retrieval in milliseconds.
* **Accuracy:** a grounded prompt that answers only from the documents (and says so when the answer isn't there), with numbered citations linked to the source file and page.
* **Security:** every asset is self-hosted, and a Content-Security-Policy allows network calls only to the VaultAI proxy. Answers are rendered as sanitised Markdown.
* **Zero-cost deployment:** static hosting on GitHub Pages, with tests and deployment automated by GitHub Actions.

### Free Stack
| Layer | Tool | Cost |
|---|---|---|
| Hosting | GitHub Pages | Free |
| CI/CD | GitHub Actions | Free |
| PDF parsing | pdf.js | Free, open source |
| Embeddings | transformers.js + all-MiniLM-L6-v2 | Free, runs in browser |
| LLM | Groq API (gpt-oss-120b) | Free tier |
| Key proxy | Cloudflare Workers | Free tier |

## 🏗️ System Architecture

Everything inside the browser box runs on the visitor's device. Only the question and the few retrieved passages leave it.

```mermaid
flowchart LR
    subgraph Browser["Visitor's browser (GitHub Pages)"]
        PDF["PDF upload"] --> Parse["pdf.js<br/>text + header stripping"]
        Parse --> Chunk["Chunking<br/>1000 chars, 200 overlap"]
        Chunk --> Embed["all-MiniLM-L6-v2<br/>WebGPU / WASM workers"]
        Embed --> Store[("IndexedDB<br/>knowledge base")]
        Q["Question"] --> Search["Hybrid search<br/>vectors + BM25, RRF, MMR"]
        Store --> Search
        Search --> Prompt["Grounded prompt<br/>top 4 passages"]
        Answer["Answer with<br/>linked citations"]
    end
    Prompt -- "question + passages" --> Worker["Cloudflare Worker<br/>holds Groq key, rate limit"]
    Worker --> Groq["Groq API<br/>gpt-oss-120b"]
    Groq -- "streamed answer" --> Worker
    Worker -- "streamed answer" --> Answer
```

## 💻 Running Locally

Prerequisites: [Node.js 22+](https://nodejs.org).

```bash
git clone https://github.com/HarshithaAbbaiah/vault-ai-rag.git
cd vault-ai-rag
npm install
npm run dev
```

Open http://localhost:5173, upload PDFs, click **Ingest Knowledge**, and ask away. The first run downloads and verifies the ~25 MB embedding model; the browser then caches it. Questions go to the deployed proxy set in [`web/config.js`](web/config.js), which accepts `localhost:5173` and `localhost:8000`.

| Command | What it does |
|---|---|
| `npm run dev` | Development server with hot reload (http://localhost:5173) |
| `npm run build` | Production build in `dist/`, which is what GitHub Pages serves |
| `npm run preview` | Serve `dist/` at http://localhost:8000 |
| `npm test` | Unit tests (Node's built-in test runner) |
| `npm run test:e2e` | End-to-end tests in Chromium against `dist/` (run `npx playwright install chromium` once) |
| `npm run check` | Everything CI runs: unit tests, build, end-to-end tests |

## 🚀 Deployment

1. In the repository, go to **Settings → Pages** and set **Source** to **GitHub Actions** (one time).
2. Deploy the Groq proxy and put its URL in `web/config.js` (one time, see [worker/README.md](worker/README.md)).
3. Push to `main`. The [workflow](.github/workflows/pages.yml) runs the unit tests, builds with Vite, runs the end-to-end tests against the build and publishes `dist/`. Pull requests run the same checks without deploying.

The embedding model (pinned revision, SHA-256 verified) and the WebAssembly runtime are served from the site itself.

## 📁 Project Structure

```
web/                 The app (static site, built with Vite)
  index.html         UI
  style.css          Styles
  app.js             UI wiring: ingest, ask, render
  pdftext.js         PDF text clean-up (header/footer stripping)
  rag.js             Chunking, prompt, citations
  retrieval.js       Hybrid search: BM25, Reciprocal Rank Fusion, MMR
  embedder.js        Web Worker pool for embeddings
  embed.worker.js    Runs the embedding model off the main thread
  store.js           IndexedDB knowledge base
  groq.js            Client for the Groq proxy (streaming, retries, cancel)
  render.js          Safe Markdown rendering with linked citations
  config.js          The proxy URL
worker/              Cloudflare Worker that holds the Groq key
scripts/             Build-time asset download and verification
tests/               Unit tests
tests/e2e/           Playwright end-to-end tests
docs/                README images
```

## 📄 License

[MIT](LICENSE) © Harshitha A

**Created by:** Harshitha A | [LinkedIn](https://www.linkedin.com/in/harshitha-abbaiah/)
