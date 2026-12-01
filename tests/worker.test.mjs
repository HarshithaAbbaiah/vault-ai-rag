import { test } from "node:test";
import assert from "node:assert/strict";
import { handle, GROQ_URL, MODEL, TEMPERATURE, MAX_TOKENS, MAX_PROMPT_CHARS } from "../worker/src/index.js";

const SITE = "https://harshithaabbaiah.github.io";
const env = (over = {}) => ({ GROQ_API_KEY: "gsk_secret", ALLOWED_ORIGINS: `${SITE}, http://localhost:5173`, ...over });

function req(body, { origin = SITE, method = "POST", path = "/chat", headers = {} } = {}) {
  return new Request(`https://vaultai-groq.example.workers.dev${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...(origin ? { Origin: origin } : {}), ...headers },
    ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
}
const groqOk = (content = "hi") =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "Content-Type": "application/json" } });
const never = () => assert.fail("Groq should not be called");
const message = async (res) => (await res.json()).error.message;

test("forwards a fixed, capped request to Groq with the secret key", async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = { url, init }; return groqOk("27 days"); };
  const res = await handle(req({ prompt: "How many days?", stream: false, model: "something-else", max_tokens: 99999 }), env(), fetchImpl);

  assert.equal(res.status, 200);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), SITE);
  assert.equal((await res.json()).choices[0].message.content, "27 days");
  assert.equal(sent.url, GROQ_URL);
  assert.equal(sent.init.headers.Authorization, "Bearer gsk_secret");
  assert.deepEqual(JSON.parse(sent.init.body), {
    model: MODEL, temperature: TEMPERATURE, max_tokens: MAX_TOKENS, reasoning_effort: "low",
    messages: [{ role: "user", content: "How many days?" }],
  });
});

test("the model can be overridden with GROQ_MODEL", async () => {
  let sent;
  const fetchImpl = async (url, init) => { sent = JSON.parse(init.body); return groqOk(); };
  await handle(req({ prompt: "p" }), env({ GROQ_MODEL: "qwen/qwen3.6-27b" }), fetchImpl);
  assert.equal(sent.model, "qwen/qwen3.6-27b");
  assert.equal(sent.reasoning_effort, undefined);
});

test("the key never appears in a response", async () => {
  const res = await handle(req({ prompt: "p" }), env(), async () => groqOk("ok"));
  const text = await res.text();
  assert.ok(!text.includes("gsk_secret"));
  for (const [, v] of res.headers) assert.ok(!v.includes("gsk_secret"));
});

test("streams Groq's event stream straight through", async () => {
  let sentBody;
  const sse = "data: {\"choices\":[{\"delta\":{\"content\":\"Hi\"}}]}\n\ndata: [DONE]\n\n";
  const fetchImpl = async (url, init) => {
    sentBody = JSON.parse(init.body);
    return new Response(sse, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  };
  const res = await handle(req({ prompt: "p", stream: true }), env(), fetchImpl);
  assert.equal(sentBody.stream, true);
  assert.equal(res.headers.get("Content-Type"), "text/event-stream");
  assert.equal(await res.text(), sse);
});

test("rejects origins that are not allowed, and requests with no origin", async () => {
  for (const origin of ["https://evil.example", null]) {
    const res = await handle(req({ prompt: "p" }, { origin }), env(), never);
    assert.equal(res.status, 403);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), null);
  }
});

test("answers CORS preflight for allowed origins", async () => {
  const res = await handle(req(undefined, { method: "OPTIONS", origin: "http://localhost:5173" }), env(), never);
  assert.equal(res.status, 204);
  assert.equal(res.headers.get("Access-Control-Allow-Origin"), "http://localhost:5173");
  assert.match(res.headers.get("Access-Control-Allow-Methods"), /POST/);
});

test("only POST /chat is served", async () => {
  assert.equal((await handle(req({ prompt: "p" }, { path: "/other" }), env(), never)).status, 404);
  assert.equal((await handle(req(undefined, { method: "GET" }), env(), never)).status, 405);
});

test("validates the prompt", async () => {
  assert.equal((await handle(req("not json"), env(), never)).status, 400);
  assert.equal((await handle(req({ prompt: "  " }), env(), never)).status, 400);
  assert.equal((await handle(req({ prompt: 42 }), env(), never)).status, 400);
  assert.equal((await handle(req({ prompt: "x".repeat(MAX_PROMPT_CHARS + 1) }), env(), never)).status, 413);
});

test("rate-limits per visitor IP before calling Groq", async () => {
  const keys = [];
  const RATE_LIMITER = { limit: async ({ key }) => { keys.push(key); return { success: false }; } };
  const res = await handle(req({ prompt: "p" }, { headers: { "CF-Connecting-IP": "203.0.113.7" } }), env({ RATE_LIMITER }), never);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "60");
  assert.match(await message(res), /Too many questions/);
  assert.deepEqual(keys, ["203.0.113.7"]);
});

test("a rejected Groq key is reported as a proxy problem, not the visitor's", async () => {
  const res = await handle(req({ prompt: "p" }), env(), async () => new Response("{}", { status: 401 }));
  assert.equal(res.status, 502);
  assert.match(await message(res), /proxy's Groq API key was rejected/);
});

test("a missing secret gives a clear error", async () => {
  const res = await handle(req({ prompt: "p" }), env({ GROQ_API_KEY: undefined }), never);
  assert.equal(res.status, 500);
  assert.match(await message(res), /no Groq API key configured/);
});

test("Groq's rate limit and retry-after pass through", async () => {
  const fetchImpl = async () => new Response(JSON.stringify({ error: { message: "slow down" } }), { status: 429, headers: { "Retry-After": "3", "Content-Type": "application/json" } });
  const res = await handle(req({ prompt: "p" }), env(), fetchImpl);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get("Retry-After"), "3");
});

test("an unreachable Groq gives a 502", async () => {
  const res = await handle(req({ prompt: "p" }), env(), async () => { throw new TypeError("fetch failed"); });
  assert.equal(res.status, 502);
});
