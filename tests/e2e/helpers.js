import { writeFileSync } from "node:fs";
import { PROXY_URL } from "../../web/config.js";

export const PROXY_HOST = new URL(PROXY_URL).host;

/** Render HTML to a PDF file with Chromium and return its path. */
export async function makePdf(browser, testInfo, name, html) {
  const file = testInfo.outputPath(name);
  const page = await browser.newPage();
  await page.setContent(html);
  await page.pdf({ path: file });
  await page.close();
  return file;
}

export function makeCorruptPdf(testInfo) {
  const file = testInfo.outputPath("corrupt.pdf");
  writeFileSync(file, "this is not a pdf");
  return file;
}

export const policyHtml = `
  <h1>Acme Travel Policy</h1>
  <p>${"Employees must book economy class for flights under six hours. ".repeat(10)}</p>
  <div style="page-break-before:always"></div>
  <h1>Acme Leave Policy</h1>
  <p>${"Every employee receives exactly 27 days of paid annual leave per year. ".repeat(10)}</p>`;

/**
 * Fake the VaultAI Groq proxy. `answer` may be a string or a function returning one.
 * Streams SSE when the app asks for it. Returns an object recording the requests.
 */
export async function mockGroq(page, answer) {
  const calls = [];
  await page.route(PROXY_URL, (route) => {
    const body = route.request().postDataJSON();
    calls.push({ headers: route.request().headers(), body });
    const content = typeof answer === "function" ? answer(body) : answer;
    const headers = { "access-control-allow-origin": "*" };
    if (body.stream) {
      const sse = (content.match(/.{1,6}/gs) ?? [])
        .map((p) => `data: ${JSON.stringify({ choices: [{ delta: { content: p } }] })}\n\n`)
        .join("") + "data: [DONE]\n\n";
      return route.fulfill({ status: 200, contentType: "text/event-stream", headers, body: sse });
    }
    return route.fulfill({
      status: 200, contentType: "application/json", headers,
      body: JSON.stringify({ choices: [{ message: { content } }] }),
    });
  });
  return { calls, last: () => calls.at(-1) };
}

/** Collect page errors, console errors and CSP violations, and the hosts contacted. */
export function watchPage(page) {
  const errors = [];
  const hosts = new Set();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("request", (r) => hosts.add(new URL(r.url()).host));
  return { errors, hosts };
}

export async function ingest(page, files) {
  await page.setInputFiles("#files", files);
  await page.click("#ingest");
  await page.locator("#ingest-status.ok, #ingest-status.warn, #ingest-status.error").waitFor({ timeout: 120_000 });
}

export async function ask(page, question) {
  await page.fill("#question", question);
  await page.click("#ask");
  await page.locator("#answer-meta:not([hidden])").waitFor({ timeout: 60_000 });
}
