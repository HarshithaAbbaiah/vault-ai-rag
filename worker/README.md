# VaultAI Groq proxy

A tiny Cloudflare Worker that holds the Groq API key so visitors to VaultAI don't need their own.
The browser sends `{ prompt, stream }` to `POST /chat`. The Worker adds the key and forwards a
fixed request (gpt-oss-120b with low reasoning effort, temperature 0.1, at most 1024 tokens) to Groq, then streams the
answer back.

The key is stored as a Cloudflare secret. It is never in this repository and never reaches the
browser.

## How the shared key is protected

| Guard | What it does |
|---|---|
| Allowed origins | Only the sites in `ALLOWED_ORIGINS` (`wrangler.toml`) get CORS access, so other websites can't use the proxy from their pages. |
| Rate limit | 10 questions per minute per visitor IP (`[[ratelimits]]` in `wrangler.toml`). |
| Fixed request | The model, temperature and token cap are set by the Worker, and prompts over 16,000 characters are refused, so it can't be used as a general Groq endpoint. |

The origin check stops other *websites*. It can't stop a determined person calling the proxy
from a script, because the Origin header can be faked outside a browser; the rate limit is what
covers that. Groq's own free-tier limits apply on top. If the quota keeps running out, lower
the rate limit or rotate the key (step 3 again).

## Deploy (one time, free)

You need a free [Cloudflare account](https://dash.cloudflare.com/sign-up) and your Groq key
from [console.groq.com/keys](https://console.groq.com/keys). Run these from the repository root:

```bash
cd worker
npx wrangler login                      # opens the browser to sign in to Cloudflare
npx wrangler deploy                     # prints the URL, e.g. https://vaultai-groq.<you>.workers.dev
npx wrangler secret put GROQ_API_KEY    # paste the Groq key when asked; it is not echoed
```

Then put the URL, followed by `/chat`, in `web/config.js`:

```js
export const PROXY_URL = "https://vaultai-groq.<you>.workers.dev/chat";
```

Commit and push to `main`. The Pages workflow refuses to deploy while that file still holds
the placeholder.

## Changing things later

- **Rotate the key:** create a new key at Groq, run `npx wrangler secret put GROQ_API_KEY` again, then delete the old key at Groq.
- **Allow another site** (a custom domain, say): add its origin to `ALLOWED_ORIGINS` and run `npx wrangler deploy`.
- **Change the rate limit:** edit `simple = { limit = 10, period = 60 }` (the period must be 10 or 60 seconds) and redeploy.
- **Logs:** `npx wrangler tail` streams live requests and errors.

Unit tests for the Worker are in `tests/worker.test.mjs` and run with `npm test`.

## Changing the model

Groq retires models from time to time (Llama 3.3 70B was shut down in August 2026). To switch
without a code change, set a variable and redeploy:

```bash
npx wrangler deploy --var GROQ_MODEL:qwen/qwen3.6-27b
```

Or add `GROQ_MODEL = "..."` under `[vars]` in `wrangler.toml` to make it permanent. Current
models are listed at [console.groq.com/docs/models](https://console.groq.com/docs/models).
