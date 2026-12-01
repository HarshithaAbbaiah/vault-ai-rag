import { defineConfig, devices } from "@playwright/test";

// End-to-end tests run against the production build (npm run build) served by `vite preview`,
// so the real CSP, bundled workers, model and WebAssembly runtime are exercised.
export default defineConfig({
  testDir: "tests/e2e",
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1, // each test loads the embedding model in a worker pool; run them one at a time
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: {
    baseURL: "http://localhost:4317/",
    viewport: { width: 1440, height: 900 },
    trace: "retain-on-failure",
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"], viewport: { width: 1440, height: 900 } } }],
  webServer: {
    command: "npx vite preview --port 4317 --strictPort",
    url: "http://localhost:4317/",
    reuseExistingServer: false, // never test whatever else happens to be on this port
  },
});
