// Runs the embedding model off the main thread so the UI never freezes.
// Protocol (all messages carry the request `id`):
//   in:  { type: "init", id, baseUrl }                 -> out: { type: "ready", id, device }
//   in:  { type: "embed", id, texts }                  -> out: { type: "progress", id, done, total }*
//                                                              { type: "result", id, vectors: Float32Array[] }
//   any failure                                        -> out: { type: "error", id, message }
import { pipeline, env } from "@huggingface/transformers";

const EMBED_MODEL = "Xenova/all-MiniLM-L6-v2";
const BATCH = 32;

let extractorPromise = null;
let device = null;

async function hasWebGPU() {
  try {
    return !!(navigator.gpu && (await navigator.gpu.requestAdapter()));
  } catch {
    return false;
  }
}

async function load(baseUrl) {
  env.allowRemoteModels = false;
  env.allowLocalModels = true;
  env.localModelPath = new URL("models/", baseUrl).href;
  env.backends.onnx.wasm.wasmPaths = new URL("ort/", baseUrl).href;

  if (await hasWebGPU()) {
    try {
      const extractor = await pipeline("feature-extraction", EMBED_MODEL, { device: "webgpu", dtype: "q8" });
      device = "webgpu";
      return extractor;
    } catch (err) {
      console.warn("WebGPU unavailable, falling back to WebAssembly:", err);
    }
  }
  const extractor = await pipeline("feature-extraction", EMBED_MODEL, { device: "wasm", dtype: "q8" });
  device = "wasm";
  return extractor;
}

async function embed(id, texts) {
  const extractor = await extractorPromise;
  const vectors = [];
  for (let i = 0; i < texts.length; i += BATCH) {
    const out = await extractor(texts.slice(i, i + BATCH), { pooling: "mean", normalize: true });
    const [rows, dims] = out.dims;
    for (let r = 0; r < rows; r++) vectors.push(out.data.slice(r * dims, (r + 1) * dims));
    if (texts.length > BATCH) self.postMessage({ type: "progress", id, done: vectors.length, total: texts.length });
  }
  self.postMessage({ type: "result", id, vectors }, vectors.map((v) => v.buffer));
}

self.onmessage = async ({ data }) => {
  const { type, id } = data;
  try {
    if (type === "init") {
      extractorPromise ??= load(data.baseUrl);
      await extractorPromise;
      self.postMessage({ type: "ready", id, device });
    } else if (type === "embed") {
      if (!extractorPromise) throw new Error("Embedder not initialised.");
      await embed(id, data.texts);
    }
  } catch (err) {
    if (type === "init") extractorPromise = null; // allow a retry
    self.postMessage({ type: "error", id, message: err?.message ?? String(err) });
  }
};
