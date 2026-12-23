// Shared Gemini helpers for /api/ai (one-off prompts) and /api/agent (the
// tool-calling assistant). Files in api/_lib are NOT turned into endpoints
// by Vercel (folders starting with "_" are skipped).
//
// The API key only ever comes from the server's environment
// (GEMINI_API_KEY in Vercel → Settings → Environment Variables).

// Main model first; if it's busy even after retries (or Google has retired
// it — 404), the next one is tried.
export const GEMINI_MODELS = ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite"];

const API_BASE = process.env.GEMINI_API_BASE || "https://generativelanguage.googleapis.com";

export function geminiKey() {
  const key = process.env.GEMINI_API_KEY;
  if (!key) {
    const e = new Error("No AI provider configured — set GEMINI_API_KEY in your Vercel environment variables.");
    e.status = 500;
    throw e;
  }
  return key;
}

// "High demand" / overloaded / rate-limit errors are temporary — worth retrying.
export function isBusyError(e) {
  return e?.status === 429 || e?.status === 500 || e?.status === 503 || e?.status === 529 ||
    /high demand|overloaded|unavailable|try again later|rate limit/i.test(e?.message || "");
}

// Try up to 3 times, waiting a little longer each time.
async function withRetry(fn, waits = [3000, 8000]) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (e) {
      if (attempt >= waits.length || !isBusyError(e)) throw e;
      console.warn(`AI busy (attempt ${attempt + 1}), retrying in ${waits[attempt]}ms`);
      await new Promise((r) => setTimeout(r, waits[attempt]));
    }
  }
}

// One raw generateContent call. Returns the first candidate's content
// ({ role: "model", parts: [...] }) exactly as Gemini sent it — the agent
// loop must send it back unchanged (it can carry "thought signatures").
async function generateOnce(model, body) {
  const url = `${API_BASE}/v1beta/models/${model}:generateContent`;
  const res = await fetch(url, {
    method: "POST",
    // Key in a header, not the URL, so it never ends up in request logs.
    headers: { "Content-Type": "application/json", "x-goog-api-key": geminiKey() },
    body: JSON.stringify(body),
  });
  let data = {};
  try { data = await res.json(); } catch { /* empty body */ }
  if (!res.ok) {
    const err = new Error(data?.error?.message || `Gemini error (${res.status})`);
    err.status = res.status;
    err.fromGemini = true;
    throw err;
  }
  const cand = data.candidates?.[0];
  if (!cand?.content) {
    const reason = data.promptFeedback?.blockReason || cand?.finishReason || "no answer";
    const err = new Error(`The AI returned no answer (${reason}).`);
    err.status = 502;
    err.fromGemini = true;
    throw err;
  }
  return cand.content;
}

// Call with retries, falling back through GEMINI_MODELS.
// `opts.models` lets the agent pin the model it started with.
export async function generate(body, { models = GEMINI_MODELS } = {}) {
  let lastErr;
  for (const model of models) {
    try {
      const content = await withRetry(() => generateOnce(model, body), model === models[0] ? [3000, 8000] : [4000]);
      return { content, model };
    } catch (e) {
      lastErr = e;
      if (!(isBusyError(e) || e?.status === 404)) throw e;
      console.warn(`Gemini model ${model} unavailable (${e.status}), trying next`);
    }
  }
  throw lastErr;
}

export const textOf = (content) => (content?.parts || []).map((p) => (p.thought ? "" : p.text)).filter(Boolean).join("\n\n");

// The original one-off prompt used by the app's existing AI features.
export async function simplePrompt({ text, files = [], useSearch = false }) {
  const parts = [{ text }];
  files.forEach(({ data, mimeType }) => parts.push({ inlineData: { mimeType: mimeType || "image/jpeg", data } }));
  const body = { contents: [{ role: "user", parts }] };
  if (useSearch) body.tools = [{ googleSearch: {} }];
  const { content } = await generate(body);
  return textOf(content);
}
