import { test, expect } from "@playwright/test";
import { makePdf, makeCorruptPdf, policyHtml, mockGroq, watchPage, ingest, ask, PROXY_HOST } from "./helpers.js";
import { PROXY_URL } from "../../web/config.js";

test("ingest, ask and get an answer with sources; only the proxy is contacted", async ({ page, browser }, testInfo) => {
  const watch = watchPage(page);
  const groq = await mockGroq(page, "You get **27 days** of paid leave [1].");
  const policy = await makePdf(browser, testInfo, "policy.pdf", policyHtml);
  await page.goto("/");

  await expect(page.locator('meta[http-equiv="Content-Security-Policy"]')).toHaveCount(1);
  await expect(page.locator("#api-key")).toHaveCount(0); // no key to paste

  // Asking before ingesting shows the original warning.
  await page.fill("#question", "How many leave days?");
  await page.click("#ask");
  await expect(page.locator("#warning")).toHaveText("Please upload documents to build the brain.");

  // A corrupt file is skipped; the good one is indexed.
  await ingest(page, [policy, makeCorruptPdf(testInfo)]);
  await expect(page.locator("#ingest-status")).toContainText("Brain Updated! 2 chunks indexed.");
  await expect(page.locator("#ingest-status")).toContainText("Skipped 1 file(s): corrupt.pdf");
  await expect(page.locator("#kpi-docs")).toHaveText("1");
  await expect(page.locator("#kpi-pages")).toHaveText("2");
  await expect(page.locator("#engine-value")).toHaveText(/wasm|webgpu/);

  await ask(page, "How many leave days?");

  await expect(page.locator("#answer strong")).toHaveText("27 days");
  await expect(page.locator("#source-1 h3")).toHaveText("policy.pdf, page 2");
  await expect(page.locator("#source-1")).toHaveClass(/cited/);
  await expect(page.locator("#answer-meta")).toContainText("1/2 sources cited");
  await expect(page.locator("#kpi-latency")).not.toHaveText("—");

  const req = groq.last();
  expect(req.headers.authorization).toBeUndefined();
  expect(Object.keys(req.body).sort()).toEqual(["prompt", "stream"]);
  expect(req.body.stream).toBe(true);
  expect(req.body.prompt).toContain("27 days");

  expect([...watch.hosts].sort()).toEqual(["localhost:4317", PROXY_HOST].sort());
  const csp = await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute("content");
  expect(csp).toContain(`connect-src 'self' ${new URL(PROXY_URL).origin}`);
  expect(csp).not.toContain("api.groq.com");

  // A key saved by an earlier version of the app is wiped from the browser.
  await page.evaluate(() => localStorage.setItem("vaultai.groqKey", "gsk_old"));
  await page.reload();
  await expect(page.locator("#kpi-docs")).toHaveText("1");
  expect(await page.evaluate(() => localStorage.getItem("vaultai.groqKey"))).toBeNull();
  expect(watch.errors).toEqual([]);
});

test("a hung request can be cancelled", async ({ page, browser }, testInfo) => {
  const policy = await makePdf(browser, testInfo, "policy.pdf", policyHtml);
  await page.route(PROXY_URL, () => { /* never answers */ });
  await page.goto("/");
  await ingest(page, policy);
  await page.fill("#question", "How many leave days?");
  await page.click("#ask");
  await page.click("#cancel");
  await expect(page.locator("#warning")).toHaveText("Cancelled.");
  await expect(page.locator("#ask")).toBeEnabled();
  await expect(page.locator("#cancel")).toBeHidden();
});

test("the knowledge base persists, de-duplicates and can be removed", async ({ page, browser }, testInfo) => {
  await mockGroq(page, "persisted answer");
  const policy = await makePdf(browser, testInfo, "policy.pdf", policyHtml);
  const other = await makePdf(browser, testInfo, "other.pdf", "<h1>Security Policy</h1><p>Passwords rotate every 90 days.</p>");
  const names = page.locator("#doc-list .doc-name");
  await page.goto("/");
  await ingest(page, policy);
  await expect(names).toHaveText(["policy.pdf"]);

  await page.reload();
  await expect(names).toHaveText(["policy.pdf"]);
  await expect(page.locator("#ingest-status")).toHaveText("Restored 2 chunks from this browser.");
  await ask(page, "How many leave days?");
  await expect(page.locator("#source-1 h3")).toHaveText("policy.pdf, page 2");

  // Same file again (no duplicate) plus a new one.
  await ingest(page, [policy, other]);
  await expect(names).toHaveText(["policy.pdf", "other.pdf"]);
  await expect(page.locator("#doc-summary")).toHaveText("2 documents · 3 chunks");

  await page.click('#doc-list button[aria-label="Remove policy.pdf"]');
  await expect(names).toHaveText(["other.pdf"]);

  page.once("dialog", (d) => d.accept());
  await page.click("#clear-all");
  await expect(names).toHaveCount(0);
  await page.reload();
  await expect(page.locator("#doc-summary")).toHaveText("No documents yet.");
  await expect(page.locator("#kpi-chunks")).toHaveText("0");
});

test("hybrid retrieval, header stripping, citations and safe Markdown", async ({ page, browser }, testInfo) => {
  const watch = watchPage(page);
  const groq = await mockGroq(page, 'The code is **QX-7781** [1].\n\n- approved for laptops [1]\n\n<img src=x onerror="window.__xss=1">');
  const filler = "Quarterly operations summary covering staffing, budgets and facilities. ".repeat(6);
  const report = await makePdf(browser, testInfo, "report.pdf", [1, 2, 3, 4].map((n) => `
    <div style="page-break-after:always">
      <p>ACME CONFIDENTIAL REPORT</p>
      <p>${filler}${n === 3 ? " Vendor reference code QX-7781 is approved for laptop purchases." : ""}</p>
      <p>Page ${n} of 4</p>
    </div>`).join(""));
  await page.goto("/");
  await ingest(page, report);
  await ask(page, "Which vendor reference code is approved?");

  const prompt = groq.last().body.prompt;
  expect(prompt).not.toContain("ACME CONFIDENTIAL REPORT");
  expect(prompt).not.toMatch(/Page \d of 4/);
  expect(prompt).toContain("Cite the sources");

  await expect(page.locator("#source-1 h3")).toHaveText("report.pdf, page 3");
  await expect(page.locator("#answer a.cite")).toHaveCount(2);
  await expect(page.locator("#answer li")).toHaveCount(1);
  await expect(page.locator("#answer img")).toHaveCount(0);
  expect(await page.evaluate(() => window.__xss)).toBeUndefined();

  await expect(page.locator("#source-1 mark").first()).toBeVisible();
  const toggle = page.locator("#source-1 .source-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator("#source-1 p")).toContainText("QX-7781");

  await page.locator("#answer a.cite").first().click();
  await expect(page.locator("#source-1")).toBeInViewport();

  expect(watch.errors).toEqual([]);
});

test("the layout fits a phone screen without horizontal scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);
  await expect(page.locator(".panel-kb")).toBeVisible();
});

test("follow-up questions use the conversation, and New conversation starts fresh", async ({ page, browser }, testInfo) => {
  const watch = watchPage(page);
  const groq = await mockGroq(page, (body) =>
    body.prompt.includes("Question: And how many sick days?") ? "Employees get **8 days** of sick leave [1]." : "You get **27 days** of paid leave [1].");
  const policy = await makePdf(browser, testInfo, "policy.pdf", policyHtml);
  await page.goto("/");
  await ingest(page, policy);

  await ask(page, "How many leave days?");
  await expect(page.locator("#thread-head")).toBeVisible();
  await expect(page.locator("#thread li")).toHaveCount(0);
  await expect(page.locator("#question")).toHaveValue("");
  expect(groq.last().body.prompt).not.toContain("<conversation>");

  // The follow-up carries the earlier turn, and the earlier turn moves into the thread.
  await ask(page, "And how many sick days?");
  const prompt = groq.last().body.prompt;
  expect(prompt).toContain("<conversation>\nUser: How many leave days?\nAssistant: You get **27 days** of paid leave [1].\n</conversation>");
  expect(prompt).toMatch(/Question: And how many sick days\?$/);
  await expect(page.locator("#thread li")).toHaveCount(1);
  await expect(page.locator("#thread .turn-q")).toHaveText("How many leave days?");
  await expect(page.locator("#current-question")).toHaveText("And how many sick days?");
  await expect(page.locator("#answer strong")).toHaveText("8 days");
  await expect(page.locator("#thread a.cite")).toHaveCount(0); // only the current answer's citations are links

  // New conversation clears the thread, and the next question has no history.
  await page.click("#new-chat");
  await expect(page.locator("#thread li")).toHaveCount(0);
  await expect(page.locator("#thread-head")).toBeHidden();
  await expect(page.locator("#answer-empty")).toBeVisible();
  await ask(page, "How many leave days?");
  expect(groq.last().body.prompt).not.toContain("<conversation>");

  expect(watch.errors).toEqual([]);
});
