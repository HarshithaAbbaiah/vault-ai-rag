import { defineConfig } from "vite";
import { PROXY_URL } from "./web/config.js";

// Everything the page needs is served from its own origin; the only external host is the
// VaultAI Groq proxy (worker/). 'wasm-unsafe-eval' is required to compile the ONNX Runtime module.
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  `connect-src 'self' ${new URL(PROXY_URL).origin}`,
  "img-src 'self' data:",
  "style-src 'self'",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'none'",
].join("; ");

export default defineConfig({
  root: "web",
  base: "./",
  publicDir: "public",
  build: {
    outDir: "../dist",
    emptyOutDir: true,
    target: "es2022",
    chunkSizeWarningLimit: 1500,
    // Never inline assets as data: URIs; the CSP only allows same-origin fonts and scripts.
    assetsInlineLimit: 0,
  },
  worker: { format: "es" },
  optimizeDeps: { exclude: ["@huggingface/transformers"] },
  plugins: [
    {
      // transformers.js references its own copy of the ONNX Runtime .wasm, but the app loads the
      // runtime from /ort/ (env.backends.onnx.wasm.wasmPaths), so drop the unused 21 MB duplicate.
      name: "drop-duplicate-ort-wasm",
      apply: "build",
      generateBundle(_, bundle) {
        for (const name of Object.keys(bundle)) {
          if (/^assets\/ort-wasm.*\.wasm$/.test(name)) delete bundle[name];
        }
      },
    },
    {
      // Only in production builds: Vite's dev server injects inline scripts for hot reload.
      name: "inject-csp",
      apply: "build",
      transformIndexHtml: (html) =>
        html.replace("<head>", `<head>\n  <meta http-equiv="Content-Security-Policy" content="${CSP}">`),
    },
  ],
});
