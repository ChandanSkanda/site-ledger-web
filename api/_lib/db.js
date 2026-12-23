// Read-only database access for the AI assistant.
//
// Connects as the `ledger_agent` Postgres user (see
// supabase/agent_readonly.sql), which can only SELECT from three tables.
// On top of that, every query runs inside a READ ONLY transaction with a
// short statement timeout — so even a bug here can't change your data.
//
// Connection string: AGENT_DATABASE_URL in Vercel's environment variables.
// Never put it in front-end code (no VITE_ prefix!).

import postgres from "postgres";
import { httpError } from "./auth.js";

let sql = null;

function client() {
  const url = process.env.AGENT_DATABASE_URL;
  if (!url) throw httpError(500, "The AI assistant isn't set up yet — add AGENT_DATABASE_URL in Vercel (see supabase/agent_readonly.sql).");
  if (!sql) {
    const local = /@(localhost|127\.0\.0\.1)[:/]/.test(url) || /host=\/|@\/var\/run/.test(url);
    sql = postgres(url, {
      max: 2,
      prepare: false, // required by Supabase's transaction pooler (port 6543)
      idle_timeout: 20,
      connect_timeout: 10,
      ssl: local ? false : "require",
      onnotice: () => {},
    });
  }
  return sql;
}

// Run fn(tx) in a read-only transaction. All queries inside use the
// tagged-template form tx`... ${value}`, which sends values as parameters —
// never pasted into the SQL text.
export async function readOnly(fn) {
  return client().begin("read only", async (tx) => {
    await tx`set local statement_timeout = '5s'`;
    return fn(tx);
  });
}

// Safety check (owner-only, from the Ask AI screen): try a write OUTSIDE
// our read-only wrapper and confirm the database itself refuses it, and
// report what this database user is allowed to do.
export async function safetyCheck() {
  const db = client();
  let write;
  try {
    await db.begin(async (tx) => {
      await tx`insert into kv_store (project_id, key, value) values (${"00000000-0000-0000-0000-000000000000"}, ${"__agent_write_probe"}, ${tx.json({})})`;
      throw new Error("__rollback__");
    });
    write = { refused: false, message: "The write was NOT refused." };
  } catch (e) {
    write = e.message === "__rollback__"
      ? { refused: false, message: "The write was NOT refused (rolled back, nothing saved)." }
      : { refused: true, message: e.message };
  }
  const [p] = await db`
    select current_user as db_user,
      has_table_privilege(current_user, 'public.kv_store', 'INSERT') as kv_insert,
      has_table_privilege(current_user, 'public.kv_store', 'UPDATE') as kv_update,
      has_table_privilege(current_user, 'public.kv_store', 'DELETE') as kv_delete,
      has_table_privilege(current_user, 'public.kv_store', 'SELECT') as kv_select,
      has_table_privilege(current_user, 'public.audit_log', 'SELECT') as audit_select,
      has_table_privilege(current_user, 'public.profiles', 'SELECT') as profiles_select,
      has_column_privilege(current_user, 'public.projects', 'invite_code', 'SELECT') as invite_code_select`;
  const ok = write.refused && !p.kv_insert && !p.kv_update && !p.kv_delete && p.kv_select && !p.audit_select && !p.profiles_select && !p.invite_code_select;
  return { ok, write, privileges: p };
}

// For tests.
export async function closeDb() {
  if (sql) { await sql.end({ timeout: 2 }); sql = null; }
}
