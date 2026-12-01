// Where the app sends questions: the VaultAI Groq proxy (worker/), which holds the Groq API key.
// The browser never sees a key. The Content-Security-Policy (vite.config.js) allows only this origin.
export const PROXY_URL = "https://vaultai-groq.YOUR-SUBDOMAIN.workers.dev/chat";
