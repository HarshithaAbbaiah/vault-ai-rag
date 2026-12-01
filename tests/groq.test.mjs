import { test } from "node:test";
import assert from "node:assert/strict";
import { askGroq } from "../web/groq.js";
import { PROXY_URL } from "../web/config.js";

const ok = (content) =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200 });
const err = (status, body = {}, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers });
const noSleep = async () => {};

test("posts only the prompt to the proxy, with no key or credentials", async () => {
  let req;
  const fetchImpl = async (url, init) => { req = { url, init }; return ok("hi"); };
  const answer = await askGroq({ prompt: "p", fetchImpl });
  assert.equal(answer, "hi");
  assert.equal(req.url, PROXY_URL);
  assert.deepEqual(JSON.parse(req.init.body), { prompt: "p" });
  assert.deepEqual(Object.keys(req.init.headers), ["Content-Type"]);
});

test("a proxy error shows the proxy's message and is not retried", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return err(502, { error: { message: "key was rejected" } }); };
  await assert.rejects(askGroq({ prompt: "p", fetchImpl, sleep: noSleep }), /502: key was rejected/);
  assert.equal(calls, 1);
});

test("a long retry-after (the proxy's per-minute limit) is reported, not waited out", async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return err(429, { error: { message: "Too many questions" } }, { "retry-after": "60" });
  };
  await assert.rejects(
    askGroq({ prompt: "p", fetchImpl, sleep: () => assert.fail("should not wait") }),
    /Too many questions/,
  );
  assert.equal(calls, 1);
});

test("429 is retried, honouring retry-after, then succeeds", async () => {
  const waits = [];
  const responses = [err(429, {}, { "retry-after": "2" }), err(429), ok("done")];
  const fetchImpl = async () => responses.shift();
  const answer = await askGroq({ prompt: "p", fetchImpl, sleep: async (ms) => waits.push(ms) });
  assert.equal(answer, "done");
  assert.equal(waits.length, 2);
  assert.equal(waits[0], 2000);
});

test("429 gives up after the retry limit", async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return err(429); };
  await assert.rejects(askGroq({ prompt: "p", fetchImpl, sleep: noSleep }), /rate limit/i);
  assert.equal(calls, 3);
});

test("other API errors include Groq's message", async () => {
  const fetchImpl = async () => err(400, { error: { message: "bad model" } });
  await assert.rejects(askGroq({ prompt: "p", fetchImpl }), /AI service error 400: bad model/);
});

test("times out when Groq does not answer", async () => {
  const fetchImpl = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  await assert.rejects(askGroq({ prompt: "p", fetchImpl, timeoutMs: 20 }), /timed out/i);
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
  const answer = await askGroq({ prompt: "p", fetchImpl, onToken: (text) => seen.push(text) });
  assert.equal(sentBody.stream, true);
  assert.equal(answer, "Hello wörld [1]");
  assert.deepEqual(seen, ["Hel", "Hello ", "Hello wörld [1]"]);
});

test("a stream error event is raised", async () => {
  const fetchImpl = async () => sseResponse([delta("partial"), { error: { message: "overloaded" } }]);
  await assert.rejects(askGroq({ prompt: "p", fetchImpl, onToken: () => {} }), /overloaded/);
});

test("caller can cancel", async () => {
  const controller = new AbortController();
  const fetchImpl = (url, init) =>
    new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
  const p = askGroq({ prompt: "p", fetchImpl, signal: controller.signal });
  controller.abort();
  await assert.rejects(p, (e) => e.name === "AbortError");
});
