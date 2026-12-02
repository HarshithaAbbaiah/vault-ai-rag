// Renders the fictional evaluation documents in eval/sources/*.html to PDFs in eval/docs/.
// Run after editing a source: `node eval/make-docs.mjs`. The PDFs are committed so the
// evaluation always reads exactly the same files.
import { chromium } from "@playwright/test";
import { readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const NAMES = {
  "helix-it-security-policy.html": "Helix_IT_Security_Policy.pdf",
  "helix-travel-expense-policy.html": "Helix_Travel_Expense_Policy.pdf",
};

const browser = await chromium.launch();
const page = await browser.newPage();
for (const file of await readdir(join(here, "sources"))) {
  const out = NAMES[file];
  if (!out) continue;
  await page.goto(pathToFileURL(join(here, "sources", file)).href);
  await page.pdf({ path: join(here, "docs", out), format: "A4", preferCSSPageSize: true });
  console.log(`eval/docs/${out}`);
}
await browser.close();
