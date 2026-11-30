// Main-thread client for embed.worker.js.
//
// GitHub Pages cannot send the COOP/COEP headers that multi-threaded WebAssembly needs, so each
// worker runs the model on one thread. To use more cores we run a small pool of workers and split
// large embedding jobs between them. With WebGPU a single worker is used (the GPU is the bottleneck).

const MAX_WORKERS = 4;

class WorkerClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.worker = new Worker(new URL("./embed.worker.js", import.meta.url), { type: "module" });
    this.pending = new Map();
    this.nextId = 1;
    this.worker.onmessage = ({ data }) => this.#onMessage(data);
    this.worker.onerror = (e) => {
      const err = new Error(e.message || "Embedding worker crashed.");
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    };
  }

  request(message, onProgress) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, onProgress });
      this.worker.postMessage({ ...message, id });
    });
  }

  #onMessage({ type, id, ...rest }) {
    const p = this.pending.get(id);
    if (!p) return;
    if (type === "progress") return p.onProgress?.(rest.done);
    this.pending.delete(id);
    if (type === "error") p.reject(new Error(rest.message));
    else p.resolve(rest);
  }

  async init() {
    const { device } = await this.request({ type: "init", baseUrl: this.baseUrl });
    return device;
  }

  async embed(texts, onProgress) {
    const { vectors } = await this.request({ type: "embed", texts }, onProgress);
    return vectors;
  }

  terminate() {
    this.worker.terminate();
  }
}

export class Embedder {
  constructor(baseUrl = document.baseURI) {
    this.baseUrl = baseUrl;
    this.workers = [];
    this.device = null;
    this.readyPromise = null;
  }

  /** Load the model (once). Resolves to the device in use: "webgpu" or "wasm". */
  ready() {
    this.readyPromise ??= this.#start().catch((err) => {
      this.workers.forEach((w) => w.terminate());
      this.workers = [];
      this.readyPromise = null;
      throw err;
    });
    return this.readyPromise;
  }

  async #start() {
    const first = new WorkerClient(this.baseUrl);
    this.workers = [first];
    this.device = await first.init();
    if (this.device === "wasm") {
      const extra = Math.max(0, Math.min(MAX_WORKERS, (navigator.hardwareConcurrency || 2) - 1) - 1);
      const more = Array.from({ length: extra }, () => new WorkerClient(this.baseUrl));
      this.workers.push(...more);
      // Spare workers are optional: if one fails to load, carry on without it.
      const results = await Promise.allSettled(more.map((w) => w.init()));
      this.workers = this.workers.filter((w, i) => i === 0 || results[i - 1].status === "fulfilled");
    }
    return this.device;
  }

  get workerCount() {
    return this.workers.length;
  }

  /** Embed texts; resolves to normalised Float32Array vectors in input order. */
  async embed(texts, onProgress) {
    await this.ready();
    if (texts.length < 64 || this.workers.length === 1) {
      return this.workers[0].embed(texts, (done) => onProgress?.(done, texts.length));
    }
    const n = this.workers.length;
    const size = Math.ceil(texts.length / n);
    const done = new Array(n).fill(0);
    const parts = await Promise.all(
      this.workers.map((w, i) =>
        w.embed(texts.slice(i * size, (i + 1) * size), (d) => {
          done[i] = d;
          onProgress?.(done.reduce((a, b) => a + b, 0), texts.length);
        }),
      ),
    );
    return parts.flat();
  }
}
