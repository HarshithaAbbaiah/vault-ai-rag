// VaultAI Groq proxy (Cloudflare Worker).
//
// The browser app sends { prompt, stream } here; this Worker adds the Groq API key (a Worker
// secret, never sent to the browser) and forwards a fixed, capped request to Groq. Visitors
// therefore don't need a key of their own.
//
// Protection for the shared free-tier key:
// - Only origins listed in ALLOWED_ORIGINS get CORS access (stops other sites embedding it).
// - A per-IP rate limit (RATE_LIMITER binding) caps how fast anyone can spend the quota.
// - The model, temperature and max_tokens are fixed here, and the prompt size is capped,
//   so the proxy can't be used as a general-purpose Groq endpoint.

export const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
// llama-3.3-70b-versatile was shut down on Groq's free tier on 2026-08-16; this is Groq's
// recommended replacement. Override without a code change with the GROQ_MODEL variable.
export const MODEL = "openai/gpt-oss-120b";
export const TEMPERATURE = 0.1;
export const MAX_TOKENS = 1024;
export const MAX_PROMPT_CHARS = 16_000;

const jsonError = (status, message, headers = {}) =>
  new Response(JSON.stringify({ error: { message } }), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers },
  });

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Expose-Headers": "Retry-After",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
}

export function groqBody(env, prompt, stream) {
  const model = env.GROQ_MODEL || MODEL;
  return {
    model,
    temperature: TEMPERATURE,
    max_tokens: MAX_TOKENS,
    // gpt-oss models think before answering; grounded QA over given passages needs little of it,
    // and low effort keeps answers fast and within the token cap.
    ...(model.startsWith("openai/gpt-oss") ? { reasoning_effort: "low" } : {}),
    messages: [{ role: "user", content: prompt }],
    ...(stream ? { stream: true } : {}),
  };
}

export async function handle(request, env, fetchImpl = fetch) {
  const allowed = (env.ALLOWED_ORIGINS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const origin = request.headers.get("Origin");
  if (!origin || !allowed.includes(origin)) return jsonError(403, "This site is not allowed to use the VaultAI proxy.");
  const cors = corsHeaders(origin);

  if (new URL(request.url).pathname !== "/chat") return jsonError(404, "Not found.", cors);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return jsonError(405, "Method not allowed.", { ...cors, Allow: "POST, OPTIONS" });
  if (!env.GROQ_API_KEY) return jsonError(500, "The VaultAI proxy has no Groq API key configured.", cors);

  if (env.RATE_LIMITER) {
    const key = request.headers.get("CF-Connecting-IP") ?? "unknown";
    const { success } = await env.RATE_LIMITER.limit({ key });
    if (!success) {
      return jsonError(429, "Too many questions in a short time. Wait a minute and try again.", { ...cors, "Retry-After": "60" });
    }
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return jsonError(400, "Request body must be JSON.", cors);
  }
  const prompt = body?.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) return jsonError(400, "Missing prompt.", cors);
  if (prompt.length > MAX_PROMPT_CHARS) return jsonError(413, "The question and its context are too long.", cors);
  const stream = body.stream === true;

  let upstream;
  try {
    upstream = await fetchImpl(GROQ_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.GROQ_API_KEY}` },
      body: JSON.stringify(groqBody(env, prompt, stream)),
      signal: request.signal,
    });
  } catch {
    return jsonError(502, "Could not reach Groq.", cors);
  }

  // A rejected key is the proxy owner's problem, not the visitor's: don't report it as theirs.
  if (upstream.status === 401 || upstream.status === 403) {
    return jsonError(502, "The VaultAI proxy's Groq API key was rejected.", cors);
  }

  const headers = new Headers(cors);
  headers.set("Cache-Control", "no-store");
  for (const name of ["Content-Type", "Retry-After"]) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  return new Response(upstream.body, { status: upstream.status, headers });
}

export default {
  fetch: (request, env) => handle(request, env),
};
