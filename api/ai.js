// Vercel serverless function: POST /api/ai
// Body: { text: string, images?: (string | { data, mimeType })[], useSearch?: boolean }
// Header: Authorization: Bearer <Supabase session token>
//
// The one-off prompts used by the app's existing AI features (daily-log
// check, WhatsApp import, plan cross-check, price check…). Gemini only.
// GEMINI_API_KEY lives in Vercel's environment variables — never in the
// browser. Only signed-in users can call this, so nobody else can spend
// your AI quota.

import { requireUser } from "./_lib/auth.js";
import { simplePrompt } from "./_lib/gemini.js";

export const config = { maxDuration: 60 };

export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Use POST" });
  }
  try {
    await requireUser(req);
  } catch (e) {
    return res.status(e.status || 401).json({ error: e.message });
  }

  const { text, images = [], useSearch = false } = req.body || {};
  if (!text) {
    return res.status(400).json({ error: "Missing 'text'" });
  }

  // Accept either plain base64 strings (assumed JPEG — the old shape) or
  // { data, mimeType } objects, so a PDF plan upload can be sent as itself.
  const files = (Array.isArray(images) ? images : []).map((img) =>
    typeof img === "string" ? { data: img, mimeType: "image/jpeg" } : img
  );

  try {
    const out = await simplePrompt({ text, files, useSearch: !!useSearch });
    return res.status(200).json({ text: out });
  } catch (e) {
    console.error("AI request failed", e);
    return res.status(e.status === 429 ? 429 : 502).json({ error: e.message || "AI request failed" });
  }
}
