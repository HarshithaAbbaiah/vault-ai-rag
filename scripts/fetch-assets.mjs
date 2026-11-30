// Puts the runtime assets the app serves from its own origin into web/public:
//   - the embedding model, downloaded from a pinned Hugging Face revision and verified by SHA-256
//   - the ONNX Runtime WebAssembly files, copied from node_modules (integrity-checked by npm)
// Idempotent: files that are already present and verified are left alone.
import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const publicDir = join(root, "web", "public");

const MODEL = "Xenova/all-MiniLM-L6-v2";
const REVISION = "751bff37182d3f1213fa05d7196b954e230abad9";
const MODEL_FILES = {
  "config.json": "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7",
  "tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  "onnx/model_quantized.onnx": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
};

const ORT_FILES = [
  "ort-wasm-simd-threaded.wasm",
  "ort-wasm-simd-threaded.mjs",
  "ort-wasm-simd-threaded.jsep.wasm",
  "ort-wasm-simd-threaded.jsep.mjs",
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

async function existingHash(path) {
  try { return sha256(await readFile(path)); } catch { return null; }
}

for (const [file, expected] of Object.entries(MODEL_FILES)) {
  const dest = join(publicDir, "models", MODEL, file);
  if ((await existingHash(dest)) === expected) continue;
  const url = `https://huggingface.co/${MODEL}/resolve/${REVISION}/${file}`;
  console.log(`Downloading ${file}…`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to download ${url}: HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const actual = sha256(buf);
  if (actual !== expected) throw new Error(`SHA-256 mismatch for ${file}: expected ${expected}, got ${actual}`);
  await mkdir(dirname(dest), { recursive: true });
  await writeFile(dest, buf);
}

const ortDist = join(root, "node_modules", "onnxruntime-web", "dist");
await mkdir(join(publicDir, "ort"), { recursive: true });
for (const file of ORT_FILES) {
  await copyFile(join(ortDist, file), join(publicDir, "ort", file));
}

console.log("Assets ready in web/public (model verified, ONNX runtime copied).");
