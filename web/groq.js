// Groq chat-completions client: timeout, cancellation and 429 retry.

export const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";
export const GROQ_MODEL = "llama-3.3-70b-versatile";
export const TEMPERATURE = 0.1; // grounded QA: keep answers close to the context
export const MAX_TOKENS = 1024;
export const TIMEOUT_MS = 60_000;
const MAX_RETRIES = 2;
const MAX_RETRY_WAIT_MS = 10_000;

function defaultSleep(ms, signal) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason); }, { once: true });
  });
}

/** Read an OpenAI-style server-sent-event stream, calling onToken with the text so far. */
async function readStream(body, onToken) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let text = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let nl;
    while ((nl = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") return text;
      const event = JSON.parse(data);
      if (event.error) throw new Error(`Groq API error: ${event.error.message ?? "stream failed"}`);
      const piece = event.choices?.[0]?.delta?.content;
      if (piece) {
        text += piece;
        onToken(text);
      }
    }
  }
  return text;
}

/**
 * Ask Groq a single-turn question and return the answer text.
 * With `onToken`, the answer is streamed and onToken(textSoFar) is called as it arrives.
 * Throws a readable Error on failure; throws the abort reason (AbortError) if `signal` is aborted.
 */
export async function askGroq({
  apiKey,
  prompt,
  signal,
  onToken,
  fetchImpl = (...args) => fetch(...args),
  sleep = defaultSleep,
  timeoutMs = TIMEOUT_MS,
}) {
  for (let attempt = 0; ; attempt++) {
    const timeout = new AbortController();
    const timer = setTimeout(
      () => timeout.abort(new Error(`Groq did not respond within ${timeoutMs / 1000}s (timed out).`)),
      timeoutMs,
    );
    const combined = signal ? AbortSignal.any([signal, timeout.signal]) : timeout.signal;

    let res;
    try {
      res = await fetchImpl(GROQ_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model: GROQ_MODEL,
          temperature: TEMPERATURE,
          max_tokens: MAX_TOKENS,
          messages: [{ role: "user", content: prompt }],
          ...(onToken ? { stream: true } : {}),
        }),
        signal: combined,
      });
    } finally {
      clearTimeout(timer);
    }

    if (res.status === 429 && attempt < MAX_RETRIES) {
      const retryAfter = Number(res.headers.get("retry-after"));
      const wait = retryAfter > 0 ? Math.min(retryAfter * 1000, MAX_RETRY_WAIT_MS) : 1000 * 2 ** attempt;
      await sleep(wait, signal);
      continue;
    }

    if (!res.ok) {
      let detail = "";
      try { detail = (await res.json()).error?.message ?? ""; } catch { /* non-JSON body */ }
      if (res.status === 401) throw new Error("Invalid Groq API key.");
      if (res.status === 429) throw new Error("Groq rate limit reached. Wait a moment and try again.");
      throw new Error(`Groq API error ${res.status}${detail ? `: ${detail}` : ""}`);
    }

    if (onToken) return readStream(res.body, onToken);
    const data = await res.json();
    return data.choices[0].message.content;
  }
}
