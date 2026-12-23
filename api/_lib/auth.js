// Who is calling? Every AI endpoint requires a signed-in user.
//
// The browser sends its Supabase session token (Authorization: Bearer …).
// We ask Supabase's auth server whether that token is valid — this needs
// only the public URL + anon key (the same ones the browser already has),
// never the all-powerful service_role key.

export function httpError(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s) => typeof s === "string" && UUID.test(s);

export async function requireUser(req) {
  const header = req.headers?.authorization || req.headers?.Authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) throw httpError(401, "Please sign in again to use AI features.");

  const url = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const anon = process.env.SUPABASE_ANON_KEY || process.env.VITE_SUPABASE_ANON_KEY;
  if (!url || !anon) throw httpError(500, "Server is missing SUPABASE_URL / SUPABASE_ANON_KEY (or the VITE_ versions).");

  let res;
  try {
    res = await fetch(`${url.replace(/\/$/, "")}/auth/v1/user`, {
      headers: { apikey: anon, Authorization: `Bearer ${token}` },
    });
  } catch {
    throw httpError(503, "Couldn't reach the sign-in service — try again in a moment.");
  }
  if (!res.ok) throw httpError(401, "Your session has expired — please sign in again.");
  const user = await res.json();
  if (!isUuid(user?.id)) throw httpError(401, "Your session has expired — please sign in again.");
  return { id: user.id, email: user.email || "" };
}
