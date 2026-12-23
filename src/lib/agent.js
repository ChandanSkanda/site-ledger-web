// Browser side of the "Ask AI" assistant (server: api/agent.js).
import { authHeaders } from "./ai";
import { getActiveProjectId } from "./activeProject";

async function post(body) {
  let res;
  try {
    res = await fetch("/api/agent", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(await authHeaders()) },
      body: JSON.stringify({ projectId: getActiveProjectId(), ...body }),
    });
  } catch {
    throw new Error("Couldn't reach the server — check your internet connection and try again.");
  }
  let data = {};
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) {
    if (res.status === 504) throw new Error("The AI took too long to answer — try a more specific question.");
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

// Ask a question. history: [{ q, a }] of earlier turns (optional).
// photoRef: e.g. "progress:<entryId>:end" or "gallery:<id>" (optional).
export function askAgent({ question, photoRef, history }) {
  return post({ question, photoRef, history });
}

// Owner-only: run one tool directly, without the AI, to see its raw output.
export function debugAgentTool(tool, args = {}) {
  return post({ debugTool: tool, debugArgs: args });
}
