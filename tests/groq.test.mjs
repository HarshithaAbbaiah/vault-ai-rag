import { test } from "node:test";
import assert from "node:assert/strict";
import { askGroq, GROQ_MODEL, TEMPERATURE, MAX_TOKENS } from "../web/groq.js";

const ok = (content) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const err = (status, body = {}, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const noSleep = async () => {};

test("sends model, low temperature, token cap and auth header", async () => {
  let req;
  const fetchImpl = async (url, init) => { req = { url, init }; return ok("hi"); };
  const answer = await askGroq({ apiKey: "gsk_x", prompt: "p", fetchImpl });
  assert.equal(answer, "hi");
  const body = JSON.parse(req.init.body);
  assert.equal(body.model, GROQ_MODEL);
  assert.equal(body.temperature, TEMPERATURE);
  assert.ok(TEMPERATURE <= 0.2);
  assert.equal(body.max_tokens, MAX_TOKENS);
  assert.deepEqual(body.messages, [{ role: "user", content: "p" }]);
  assert.equal(req.init.headers.Authorization, "Bearer gsk_x");
});

test("401 gives a clear invalid-key error and is not retried", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return err(401); };
  await assert.rejects(askGroq({ apiKey: "k", prompt: "p", fetchImpl, sleep: noSleep }), /Invalid Groq API key/);
  assert.equal(calls, 1);
});

test("429 is retried, honouring retry-after, then succeeds", async () => {
  const waits = [];
  const responses = [err(429, {}, { "retry-after": "2" }), err(429), ok("done")];
  const fetchImpl = async () => responses.shift();
  const answer = await askGroq({ apiKey: "k", prompt: "p", fetchImpl, sleep: async (ms) => waits.push(ms) });
  assert.equal(answer, "done");
  assert.equal(waits.length, 2);
  assert.equal(waits[0], 2000);
});

test("429 gives up after the retry limit", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return err(429); };
  await assert.rejects(askGroq({ apiKey: "k", prompt: "p", fetchImpl, sleep: noSleep }), /rate limit/i);
  assert.equal(calls, 3);
});

test("other API errors include Groq's message", async () => {
  const fetchImpl = async () => err(400, { error: { message: "bad model" } });
  await assert.rejects(askGroq({ apiKey: "k", prompt: "p", fetchImpl }), /400: bad model/);
});

test("times out when Groq does not answer", async () => {
  const fetchImpl = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  await assert.rejects(askGroq({ apiKey: "k", prompt: "p", fetchImpl, timeoutMs: 20 }), /timed out/i);
});

function sseResponse(events, { split = 7 } = {}) {
  // Emit the SSE payload in awkward fixed-size pieces to exercise line buffering.
  const payload = events.map((e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`).join("");
  const bytes = new TextEncoder().encode(payload);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += split) controller.enqueue(bytes.slice(i, i + split));
      controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}
const delta = (content) => ({ choices: [{ delta: { content } }] });

test("streams tokens when onToken is given", async () => {
  let sentBody;
  const fetchImpl = async (url, init) => {
    sentBody = JSON.parse(init.body);
    return sseResponse([delta("Hel"), delta("lo "), { choices: [{ delta: {} }] }, delta("wörld [1]"), "[DONE]"]);
  };
  const seen = [];
  const answer = await askGroq({ apiKey: "k", prompt: "p", fetchImpl, onToken: (text) => seen.push(text) });
  assert.equal(sentBody.stream, true);
  assert.equal(answer, "Hello wörld [1]");
  assert.deepEqual(seen, ["Hel", "Hello ", "Hello wörld [1]"]);
});

test("a stream error event is raised", async () => {
  const fetchImpl = async () => sseResponse([delta("partial"), { error: { message: "overloaded" } }]);
  await assert.rejects(askGroq({ apiKey: "k", prompt: "p", fetchImpl, onToken: () => {} }), /overloaded/);
});

test("caller can cancel", async () => {
  const controller = new AbortController();
  const fetchImpl = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const p = askGroq({ apiKey: "k", prompt: "p", fetchImpl, signal: controller.signal });
  controller.abort();
  await assert.rejects(p, (e) => e.name === "AbortError");
});
