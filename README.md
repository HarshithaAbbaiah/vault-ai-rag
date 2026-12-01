# 🔒 VaultAI | Secure Enterprise RAG System

[![Deploy to GitHub Pages](https://github.com/HarshithaAbbaiah/vault-ai-rag/actions/workflows/pages.yml/badge.svg)](https://github.com/HarshithaAbbaiah/vault-ai-rag/actions/workflows/pages.yml)
![JavaScript](https://img.shields.io/badge/Runs_in-Browser-yellow?style=flat&logo=javascript)
![GPT-OSS 120B](https://img.shields.io/badge/AI_Model-GPT--OSS_120B-purple?style=flat)
![Cost](https://img.shields.io/badge/Hosting-Free-success)

> **A privacy-first Retrieval-Augmented Generation (RAG) engine enabling secure, local-first document analysis.**

**Live app:** https://harshithaabbaiah.github.io/vault-ai-rag/



## 🌟 Project Overview

### The Problem
Enterprises sit on mountains of valuable internal data (contracts, policies, technical manuals) but are blocked from using modern Generative AI tools like ChatGPT due to severe **data privacy risks**. Uploading sensitive corporate IP to public cloud models violates compliance standards (GDPR, HIPAA, SOC2), leaving employees to manually search through thousands of PDF pages.

### The Objective
The goal was to engineer a **secure, deployable RAG (Retrieval-Augmented Generation) pipeline** that allows users to "chat" with their internal documents while adhering to strict privacy constraints:
1.  **Zero Training:** Data must not be used to train external models.
2.  **Local Storage:** The document corpus must never leave the secure hosting environment.
3.  **Verifiability:** AI answers must cite specific sources to prevent hallucinations.

### The Technical Solution
I architected **VaultAI** using a **Hybrid Local-Cloud strategy** to balance security with performance. The whole pipeline runs **inside the user's browser** and is served as a static site from GitHub Pages, so there is no server to run or pay for:
* **Ingestion Engine:** `pdf.js` extracts text from multi-page PDFs, which is then chunked (1000 characters, 200 overlap) with a recursive character splitter.
* **Local Vectorization:** `all-MiniLM-L6-v2` embeddings run **in the browser** through `transformers.js` (ONNX/WebAssembly). Raw document text is converted to vectors without ever touching an external API.
* **Vector Search:** In-memory cosine similarity over the normalised embeddings (top 4 chunks).
* **Inference Layer:** **Groq's LPU (Language Processing Unit)** API running **OpenAI gpt-oss-120b** (open-weight). It replaced Llama 3.3 70B when Groq retired that model in August 2026.
    * *Security Protocol:* Only the specific retrieved passages (context) are sent to the API, never the full document.
    * *No key needed:* Questions go through a small free Cloudflare Worker ([`worker/`](worker/README.md)) that holds the Groq key as a secret, with an origin allowlist and a per-visitor rate limit. Visitors never paste a key, and the key is never in the browser or the repo.

### The Outcome
* **Performance:** Fast answers across 100+ page documents using Groq's LPU acceleration.
* **Accuracy:** A strict "Answer based ONLY on context" prompt template, with every answer showing its source file and page.
* **Zero-cost deployment:** Static hosting on GitHub Pages, with tests and deployment automated by GitHub Actions on every push to `main`.

### Free Stack
| Layer | Tool | Cost |
|---|---|---|
| Hosting | GitHub Pages | Free |
| CI/CD | GitHub Actions | Free |
| PDF parsing | pdf.js | Free, open source |
| Embeddings | transformers.js + all-MiniLM-L6-v2 | Free, runs in browser |
| LLM | Groq API (gpt-oss-120b) | Free tier |
| Key proxy | Cloudflare Workers | Free tier |

---

## 🏗️ System Architecture
<img width="2279" height="1536" alt="system_architecture" src="https://github.com/user-attachments/assets/947312be-20f9-44b4-8d0b-670c29ae4890" />


## How to Run Locally

Prerequisites: [Node.js 20+](https://nodejs.org).

```bash
git clone https://github.com/HarshithaAbbaiah/vault-ai-rag.git
cd vault-ai-rag
npm install
npm run dev      # downloads + verifies the model once, then serves at http://localhost:5173
npm test         # unit tests
npm run build    # production build in dist/ (what GitHub Pages serves)
npx playwright install chromium   # once, for the end-to-end tests
npm run test:e2e # end-to-end tests in Chromium against dist/ (run `npm run build` first)
```

Open http://localhost:5173, upload PDFs, click **Ingest Knowledge**, and ask away. Questions go to the deployed proxy set in `web/config.js`, which accepts `localhost:5173` and `localhost:8000`. The first ingest downloads the ~25 MB embedding model, which the browser then caches.

## Deploying to GitHub Pages

1. In the repository, go to **Settings → Pages** and set **Source** to **GitHub Actions** (one-time).
2. Deploy the Groq proxy and put its URL in `web/config.js` (one-time, see [worker/README.md](worker/README.md)).
3. Push to `main`. The workflow in `.github/workflows/pages.yml` runs the unit tests, builds with Vite, runs the end-to-end tests against the build and publishes `dist/`. Pull requests run the same checks without deploying.

All code, the embedding model (pinned revision, SHA-256 verified) and the WebAssembly runtime are served from the site itself, and a Content-Security-Policy only allows network calls to the VaultAI proxy.

## Project Structure

```
web/
  index.html   UI
  style.css    Styles (light and dark mode)
  app.js       PDF reading, embeddings, UI
  groq.js      Client for the Groq proxy (streaming, retries, cancel)
  config.js    The proxy URL
  rag.js       Chunking, similarity search, prompt (pure functions, unit tested)
worker/        Cloudflare Worker that holds the Groq key (see worker/README.md)
tests/         Node unit tests
tests/e2e/     Playwright end-to-end tests
```




## Demo_Screenshot

<img width="1908" height="958" alt="demo_screenshot" src="https://github.com/user-attachments/assets/e69522be-f8e6-4787-a05c-858ee46fe816" />








**CREATED BY:**
        Harshitha A | [LinkedIn](https://www.linkedin.com/in/harshitha-abbaiah/)

