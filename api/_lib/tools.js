// The AI assistant's tools. All read-only.
//
// How the data is stored: everything lives in kv_store as one JSON value per
// (project, key) — e.g. key "progress" holds the whole daily log as a JSON
// array. Each tool runs FIXED, PARAMETERIZED queries that unpack those
// arrays inside Postgres and keep only an allow-list of fields, so images,
// files and sensitive fields never even leave the database. The AI only
// chooses which tool to call and fills in simple, validated options; it never
// writes SQL, and it can't pick the project (that comes from the signed-in
// user's verified membership).

import { readOnly } from "./db.js";
import { MAX_ROWS, MAX_TEXT, scrubText, tabsFor } from "./policy.js";

/* ---------------------------------------------------------------------- */
/*  Small helpers                                                          */
/* ---------------------------------------------------------------------- */
export const SITE_TZ = "Asia/Kolkata";
export const siteToday = () => new Intl.DateTimeFormat("en-CA", { timeZone: SITE_TZ }).format(new Date());

const DATE = /^\d{4}-\d{2}-\d{2}$/;

class ToolError extends Error {}
const fail = (msg) => { throw new ToolError(msg); };

const argStr = (v, max = 80) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const argDate = (v) => (typeof v === "string" && DATE.test(v.trim()) ? v.trim() : "");
const argInt = (v, def, min, max) => {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def;
};
const argNum = (v) => (v === undefined || v === null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const has = (hay, q) => !q || String(hay || "").toLowerCase().includes(q.toLowerCase());
const inRange = (d, from, to) => (!from || (d || "") >= from) && (!to || (d || "") <= to);
const byDateDesc = (a, b) => String(b.date || "").localeCompare(String(a.date || ""));
const t = (s, max = MAX_TEXT) => scrubText(s, max);

// Unpack a JSON-array value (e.g. "progress") into rows, keeping only `fields`.
async function kvItems(tx, projectId, key, fields) {
  const rows = await tx`
    select (
      select coalesce(jsonb_object_agg(f, e -> f), '{}'::jsonb)
      from unnest(${tx.array(fields)}::text[]) as f
      where e ? f
    ) as item
    from kv_store,
         jsonb_array_elements(case when jsonb_typeof(value) = 'array' then value else '[]'::jsonb end) as e
    where project_id = ${projectId} and key = ${key}`;
  return rows.map((r) => r.item || {});
}

// Pick `fields` from a JSON-object value (e.g. "meta").
async function kvObject(tx, projectId, key, fields) {
  const rows = await tx`
    select (
      select coalesce(jsonb_object_agg(f, value -> f), '{}'::jsonb)
      from unnest(${tx.array(fields)}::text[]) as f
      where jsonb_typeof(value) = 'object' and value ? f
    ) as obj
    from kv_store
    where project_id = ${projectId} and key = ${key}`;
  return rows[0]?.obj || {};
}

/* ---------------------------------------------------------------------- */
/*  Stage logic (same rules as the app's Progress tab)                     */
/* ---------------------------------------------------------------------- */
const STAGES = [
  "Demolition", "Excavation", "Foundation", "Plinth", "Superstructure",
  "Roof / Slab", "Brickwork", "Electrical Rough-in", "Plumbing Rough-in",
  "Plastering", "Flooring", "Painting", "Finishing",
];
const STRUCTURE_CHAIN = ["Demolition", "Excavation", "Foundation", "Plinth", "Superstructure", "Roof / Slab"];

function getStages(meta) {
  const custom = (meta.customStages || []).filter((c) => c && !STAGES.includes(c));
  const all = [...STAGES, ...custom];
  const order = (meta.stageOrder || []).filter((x) => all.includes(x));
  return [...order, ...all.filter((x) => !order.includes(x))];
}
function stageState(meta, stage, logged) {
  const done = meta.completedStages || [];
  const manualOn = done.includes(stage);
  const manualOff = (meta.stageManualOff || []).includes(stage);
  const auto = meta.stageAuto?.[stage];
  let implied = null;
  const idx = STRUCTURE_CHAIN.indexOf(stage);
  if (idx > -1) implied = STRUCTURE_CHAIN.slice(idx + 1).find((s) => logged.has(s) || done.includes(s) || meta.stageAuto?.[s]) || null;
  const aiDone = !!auto || !!implied;
  return {
    done: manualOn || (!manualOff && aiDone),
    how: manualOn ? "ticked by owner" : manualOff ? "unticked by owner" : auto ? "AI, from the log" : implied ? `implied (${implied} has started)` : null,
    date: auto?.date || "",
  };
}
function periodToDays(text) {
  const m = String(text || "").match(/(\d+(?:\.\d+)?)\s*(years?|yrs?|months?|mon|mths?|weeks?|wks?|days?)/i);
  if (!m) return null;
  const u = m[2].toLowerCase();
  const mult = u.startsWith("y") ? 365 : u.startsWith("mo") || u.startsWith("mt") || u === "mon" ? 30.44 : u.startsWith("w") ? 7 : 1;
  return Math.round(parseFloat(m[1]) * mult);
}
const daysBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 86400000);

/* ---------------------------------------------------------------------- */
/*  Citations: every item a tool returns gets a `cite` id the AI must use  */
/* ---------------------------------------------------------------------- */
function cite(ctx, kind, id, label, extra = {}) {
  const key = `${kind}:${id}`;
  if (!ctx.cites.has(key)) ctx.cites.set(key, { id: key, kind, label, ...extra });
  return key;
}

/* ---------------------------------------------------------------------- */
/*  Field allow-lists                                                      */
/* ---------------------------------------------------------------------- */
const ENTRY_FIELDS = ["id", "date", "stage", "workersCount", "description", "flag", "flagReason", "photoSlots", "extraCount", "source", "reportedBy"];
const EXPENSE_FIELDS = ["id", "date", "category", "description", "amount", "paidTo", "mode"];
const ISSUE_FIELDS = ["id", "date", "issue", "stepsTaken", "status", "raisedBy", "source"];
const PERMIT_FIELDS = ["id", "name", "status", "appliedDate", "completedDate", "cost", "notes"];
const DOC_FIELDS = ["id", "title", "type", "date", "amount", "notes", "uploadedBy"];
const GALLERY_FIELDS = ["id", "date", "note"];
const META_FIELDS = ["projectName", "budgetAllocated", "categoryBudgets", "timeline", "completedStages", "stageAuto", "stageManualOff", "customStages", "stageOrder", "planReview", "planText"];

function entryOut(ctx, e) {
  const photos = [
    ...(e.photoSlots || []).map((s) => `progress:${e.id}:${s}`),
    ...Array.from({ length: Math.min(num(e.extraCount), 8) }, (_, i) => `progress:${e.id}:extra-${i}`),
  ];
  return {
    cite: cite(ctx, "entry", e.id, `${e.date} · ${e.stage || "Log entry"}`, { date: e.date }),
    date: e.date,
    stage: e.stage,
    workers: e.workersCount || "",
    description: t(e.description),
    ai_flag: e.flag && e.flag !== "Checking" ? e.flag : "",
    ai_flag_reason: t(e.flagReason, 300),
    reported_by: t(e.reportedBy, 120),
    photo_refs: photos,
  };
}

/* ---------------------------------------------------------------------- */
/*  Tool definitions                                                       */
/* ---------------------------------------------------------------------- */
// `tab`: the app tab a person must be able to see to use this tool.
const TOOLS = {
  get_project_overview: {
    tab: "dashboard",
    description: "Overall project status: timeline (start date, days elapsed, expected duration), every construction stage with whether it's done and how we know, the latest daily log entries, counts of open hiccups and flagged entries, and the latest AI plan cross-check verdict. Use first for 'what's the status' questions.",
    parameters: { type: "object", properties: {} },
    async run(tx, _args, ctx) {
      const meta = await kvObject(tx, ctx.projectId, "meta", META_FIELDS);
      const agreement = await tx`select value -> 'builder' ->> 'completionPeriod' as period from kv_store where project_id = ${ctx.projectId} and key = 'agreement'`;
      const proj = await tx`select name, place, type from projects where id = ${ctx.projectId}`;
      const log = (await kvItems(tx, ctx.projectId, "progress", ENTRY_FIELDS)).sort(byDateDesc);
      const issues = await kvItems(tx, ctx.projectId, "issues", ["status"]);
      const logged = new Set(log.map((e) => e.stage));
      const today = siteToday();

      const tl = meta.timeline || {};
      const dated = log.filter((e) => DATE.test(e.date || "")).slice().reverse();
      const start = tl.startDate || dated.find((e) => e.stage === "Demolition")?.date || dated[0]?.date || "";
      const expected = num(tl.estimatedDays) || periodToDays(agreement[0]?.period) || null;
      const elapsed = start ? Math.max(0, daysBetween(start, today)) : null;

      const stages = getStages(meta).map((s) => {
        const st = stageState(meta, s, logged);
        const entries = log.filter((e) => e.stage === s);
        return {
          stage: s,
          status: st.done ? "done" : entries.length ? "in progress" : "not started",
          how_we_know: st.done ? st.how : entries.length ? `${entries.length} log entries` : "",
          finished_on: st.date || "",
          last_logged: entries[0]?.date || "",
        };
      });
      const pr = meta.planReview;
      return {
        project: { name: proj[0]?.name || meta.projectName || "", place: proj[0]?.place || "", type: proj[0]?.type || "" },
        today,
        timeline: {
          start_date: start || "unknown",
          start_source: tl.startDate ? "set by owner" : start ? "first log entry" : "",
          days_elapsed: elapsed,
          expected_total_days: expected,
          expected_source: tl.estimatedDays ? "set by owner" : expected ? `builder agreement (${t(agreement[0]?.period, 40)})` : "unknown",
          days_with_log_entries: new Set(log.map((e) => e.date)).size,
        },
        stages,
        latest_entries: log.slice(0, 5).map((e) => entryOut(ctx, e)),
        counts: {
          log_entries: log.length,
          open_hiccups: issues.filter((i) => i.status !== "Resolved").length,
          flagged_entries: log.filter((e) => e.flag === "Watch" || e.flag === "Red Flag").length,
        },
        latest_plan_check: pr
          ? {
              checked_at: pr.checkedAt || "",
              verdict: pr.verdict || "",
              progress_percent_estimate: pr.progressPct ?? null,
              current_stage: t(pr.currentStage, 120),
              next_milestone: t(pr.nextMilestone, 120),
              summary: t(pr.summary, 800),
              concerns: (pr.sections || [])
                .filter((s) => /DOESN'T MATCH|SAFETY/i.test(s.title))
                .flatMap((s) => (s.points || []).slice(0, 5).map((p) => `${s.title}: ${t(p, 240)}`)),
            }
          : "No plan cross-check has been run yet.",
      };
    },
  },

  get_budget_summary: {
    tab: "budget",
    description: "Money overview: total budget vs spent (expenses + permit fees), spending and budget per expense category with over/under, spending by month, builder agreement milestones (agreed vs paid), and loan sanctioned/disbursed totals. Use for budget, spending and 'over budget' questions.",
    parameters: { type: "object", properties: {} },
    async run(tx, _args, ctx) {
      const meta = await kvObject(tx, ctx.projectId, "meta", ["budgetAllocated", "categoryBudgets"]);
      const expenses = await kvItems(tx, ctx.projectId, "expenses", ["category", "amount", "date"]);
      const permits = await kvItems(tx, ctx.projectId, "permissions", ["cost"]);
      const agreement = await kvObject(tx, ctx.projectId, "agreement", ["builderName", "totalValue", "milestones"]);
      const loanRows = await tx`
        select value ->> 'enabled' as enabled, value ->> 'sanctioned' as sanctioned, value ->> 'disbursed' as disbursed,
          (select coalesce(sum(nullif(regexp_replace(e ->> 'amount', '[^0-9.]', '', 'g'), '')::numeric), 0)
             from jsonb_array_elements(case when jsonb_typeof(value -> 'entries') = 'array' then value -> 'entries' else '[]'::jsonb end) e
            where e ->> 'type' = 'Disbursement') as disbursed_entries,
          (select count(*) from jsonb_array_elements(case when jsonb_typeof(value -> 'entries') = 'array' then value -> 'entries' else '[]'::jsonb end) e
            where e ->> 'type' = 'Disbursement') as disbursement_count
        from kv_store where project_id = ${ctx.projectId} and key = 'loan'`;

      const spentExp = expenses.reduce((s, e) => s + num(e.amount), 0);
      const spentPermits = permits.reduce((s, p) => s + num(p.cost), 0);
      const total = spentExp + spentPermits;
      const allocated = num(meta.budgetAllocated);
      const catBudgets = meta.categoryBudgets || {};
      const cats = {};
      expenses.forEach((e) => {
        const c = e.category || "Other";
        cats[c] = cats[c] || { spent: 0, count: 0 };
        cats[c].spent += num(e.amount);
        cats[c].count += 1;
      });
      Object.keys(catBudgets).forEach((c) => { if (num(catBudgets[c]) && !cats[c]) cats[c] = { spent: 0, count: 0 }; });
      const byCategory = Object.entries(cats)
        .map(([category, v]) => {
          const budget = num(catBudgets[category]) || null;
          return {
            category, spent: v.spent, expenses: v.count, budget,
            remaining: budget === null ? null : budget - v.spent,
            status: budget === null ? "no budget set" : v.spent > budget ? `OVER by ${v.spent - budget}` : `${Math.round((v.spent / budget) * 100)}% used`,
          };
        })
        .sort((a, b) => b.spent - a.spent);
      const byMonth = {};
      expenses.forEach((e) => { const m = String(e.date || "").slice(0, 7) || "undated"; byMonth[m] = (byMonth[m] || 0) + num(e.amount); });
      const milestones = (agreement.milestones || []).slice(0, 20).map((m) => ({
        cite: cite(ctx, "milestone", String(m.id || m.milestone).replace(/[^A-Za-z0-9_-]/g, "").slice(0, 40) || "m", t(m.milestone, 80)),
        milestone: t(m.milestone, 120), agreed: num(m.agreedAmount), status: m.status || "Pending",
        paid: m.status === "Paid" ? num(m.paidAmount || m.agreedAmount) : 0, paid_on: m.paidDate || "",
      }));
      const paid = milestones.reduce((s, m) => s + m.paid, 0);
      const loan = loanRows[0];
      return {
        currency: "INR",
        total_budget: allocated || null,
        spent: { expenses: spentExp, permit_fees: spentPermits, total },
        remaining: allocated ? allocated - total : null,
        overall_status: !allocated ? "no total budget set" : total > allocated ? `OVER budget by ${total - allocated}` : `${Math.round((total / allocated) * 100)}% of budget used`,
        category_budgets_set: Object.values(catBudgets).some((v) => num(v) > 0),
        by_category: byCategory,
        by_month: Object.entries(byMonth).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 12).map(([month, amount]) => ({ month, amount })),
        builder_agreement: agreement.totalValue
          ? { builder: t(agreement.builderName, 80), contract_value: num(agreement.totalValue), paid, remaining: num(agreement.totalValue) - paid, milestones }
          : "No builder agreement entered.",
        loan: loan && loan.enabled === "true"
          ? { sanctioned: num(loan.sanctioned), disbursed: Number(loan.disbursement_count) ? num(loan.disbursed_entries) : num(loan.disbursed) }
          : "No loan tracked.",
        note: "Expenses and builder-agreement payments are tracked separately in the app; builder payments may also appear as 'Builder Payment' expenses.",
      };
    },
  },

  get_recent_entries: {
    tab: "progress",
    description: "The most recent daily progress log entries (newest first), optionally within a date range.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "integer", description: "How many entries (1-25, default 10)." },
        from_date: { type: "string", description: "Earliest date, YYYY-MM-DD." },
        to_date: { type: "string", description: "Latest date, YYYY-MM-DD." },
      },
    },
    async run(tx, args, ctx) {
      const limit = argInt(args.limit, 10, 1, MAX_ROWS);
      const from = argDate(args.from_date), to = argDate(args.to_date);
      const log = (await kvItems(tx, ctx.projectId, "progress", ENTRY_FIELDS)).filter((e) => inRange(e.date, from, to)).sort(byDateDesc);
      return { total_matching: log.length, entries: log.slice(0, limit).map((e) => entryOut(ctx, e)) };
    },
  },

  search_entries: {
    tab: "progress",
    description: "Search the daily progress log by keyword (in notes, stage, AI flag reason, reporter), stage, date range, or only AI-flagged entries.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword, e.g. 'PCC', 'curing', 'steel'." },
        stage: { type: "string", description: "Exact stage name, e.g. 'Foundation'." },
        from_date: { type: "string", description: "YYYY-MM-DD" },
        to_date: { type: "string", description: "YYYY-MM-DD" },
        flagged_only: { type: "boolean", description: "Only entries the AI flagged as Watch or Red Flag." },
        limit: { type: "integer", description: "1-25, default 10." },
      },
    },
    async run(tx, args, ctx) {
      const q = argStr(args.query), stage = argStr(args.stage, 60).toLowerCase();
      const from = argDate(args.from_date), to = argDate(args.to_date);
      const limit = argInt(args.limit, 10, 1, MAX_ROWS);
      const log = (await kvItems(tx, ctx.projectId, "progress", ENTRY_FIELDS))
        .filter((e) => inRange(e.date, from, to))
        .filter((e) => !stage || String(e.stage || "").toLowerCase() === stage)
        .filter((e) => !args.flagged_only || e.flag === "Watch" || e.flag === "Red Flag")
        .filter((e) => !q || has([e.description, e.stage, e.flagReason, e.reportedBy].join(" "), q))
        .sort(byDateDesc);
      return { total_matching: log.length, entries: log.slice(0, limit).map((e) => entryOut(ctx, e)) };
    },
  },

  search_expenses: {
    tab: "budget",
    description: "Search expenses by keyword (description, payee, category), category, payee, date range or amount range. Returns matching expenses plus the total of ALL matches.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword, e.g. 'cement', 'steel'." },
        category: { type: "string", description: "Material, Labor, Builder Payment, Permission / Govt Fee, Professional Fee, Transport or Other." },
        paid_to: { type: "string", description: "Part of the payee's name." },
        from_date: { type: "string", description: "YYYY-MM-DD" },
        to_date: { type: "string", description: "YYYY-MM-DD" },
        min_amount: { type: "number" },
        max_amount: { type: "number" },
        limit: { type: "integer", description: "1-25, default 10." },
      },
    },
    async run(tx, args, ctx) {
      const q = argStr(args.query), cat = argStr(args.category, 40).toLowerCase(), payee = argStr(args.paid_to, 60);
      const from = argDate(args.from_date), to = argDate(args.to_date);
      const min = argNum(args.min_amount), max = argNum(args.max_amount);
      const limit = argInt(args.limit, 10, 1, MAX_ROWS);
      const rows = (await kvItems(tx, ctx.projectId, "expenses", EXPENSE_FIELDS))
        .filter((e) => inRange(e.date, from, to))
        .filter((e) => !cat || String(e.category || "").toLowerCase() === cat)
        .filter((e) => has(e.paidTo, payee))
        .filter((e) => (min === null || num(e.amount) >= min) && (max === null || num(e.amount) <= max))
        .filter((e) => !q || has([e.description, e.paidTo, e.category].join(" "), q))
        .sort(byDateDesc);
      return {
        total_matching: rows.length,
        total_amount_of_matches: rows.reduce((s, e) => s + num(e.amount), 0),
        expenses: rows.slice(0, limit).map((e) => ({
          cite: cite(ctx, "expense", e.id, `${e.date} · ${t(e.category, 30)} · ₹${num(e.amount).toLocaleString("en-IN")}`, { date: e.date }),
          date: e.date, category: e.category, amount: num(e.amount), description: t(e.description, 200), paid_to: t(e.paidTo, 80), mode: e.mode || "",
        })),
      };
    },
  },

  get_open_issues: {
    tab: "issues",
    description: "Everything still needing attention: open hiccups (Issues tab), daily log entries the AI flagged (Watch / Red Flag), permits not yet approved, and concerns from the latest plan cross-check.",
    parameters: { type: "object", properties: {} },
    async run(tx, _args, ctx) {
      const issues = (await kvItems(tx, ctx.projectId, "issues", ISSUE_FIELDS)).filter((i) => i.status !== "Resolved").sort(byDateDesc);
      const log = (await kvItems(tx, ctx.projectId, "progress", ENTRY_FIELDS)).filter((e) => e.flag === "Watch" || e.flag === "Red Flag").sort(byDateDesc);
      const out = {
        open_hiccups: issues.slice(0, MAX_ROWS).map((i) => ({
          cite: cite(ctx, "issue", i.id, `Hiccup ${i.date}: ${t(i.issue, 60)}`, { date: i.date }),
          date: i.date, issue: t(i.issue), steps_taken: t(i.stepsTaken), status: i.status || "Open", raised_by: t(i.raisedBy, 80),
        })),
        open_hiccups_total: issues.length,
        flagged_entries: log.slice(0, 15).map((e) => ({ ...entryOut(ctx, e), description: t(e.description, 200) })),
        flagged_entries_total: log.length,
      };
      if (ctx.tabs.includes("permissions")) {
        const permits = (await kvItems(tx, ctx.projectId, "permissions", PERMIT_FIELDS)).filter((p) => p.status !== "Approved");
        out.permits_not_approved = permits.slice(0, MAX_ROWS).map((p) => ({
          cite: cite(ctx, "permit", p.id, `Permit: ${t(p.name, 60)}`),
          name: t(p.name, 120), status: p.status || "Not Started", applied: p.appliedDate || "", notes: t(p.notes, 200),
        }));
      }
      const meta = await kvObject(tx, ctx.projectId, "meta", ["planReview"]);
      const pr = meta.planReview;
      if (pr?.sections) {
        out.plan_check_concerns = {
          checked_at: pr.checkedAt || "", verdict: pr.verdict || "",
          points: pr.sections.filter((s) => /DOESN'T MATCH|SAFETY|ASK THE BUILDER/i.test(s.title)).flatMap((s) => (s.points || []).slice(0, 6).map((p) => `${s.title}: ${t(p, 240)}`)),
        };
      }
      return out;
    },
  },

  list_photos: {
    tab: "gallery",
    description: "List photos (details only, no images): daily-log photos, gallery photos and (for Budget-tab users) expense receipts. Filter by stage, date range or source. Use view_photo with a returned ref to actually look at one.",
    parameters: {
      type: "object",
      properties: {
        source: { type: "string", enum: ["all", "progress", "gallery", "receipts"], description: "Default all." },
        stage: { type: "string", description: "Daily-log stage, e.g. 'Foundation'." },
        from_date: { type: "string", description: "YYYY-MM-DD" },
        to_date: { type: "string", description: "YYYY-MM-DD" },
        limit: { type: "integer", description: "1-25, default 12." },
      },
    },
    async run(tx, args, ctx) {
      const source = ["progress", "gallery", "receipts"].includes(args.source) ? args.source : "all";
      const stage = argStr(args.stage, 60).toLowerCase();
      const from = argDate(args.from_date), to = argDate(args.to_date);
      const limit = argInt(args.limit, 12, 1, MAX_ROWS);
      let photos = [];
      if (source === "all" || source === "progress") {
        const log = await kvItems(tx, ctx.projectId, "progress", ENTRY_FIELDS);
        log.filter((e) => inRange(e.date, from, to) && (!stage || String(e.stage || "").toLowerCase() === stage)).forEach((e) => {
          const slots = [...(e.photoSlots || []), ...Array.from({ length: Math.min(num(e.extraCount), 8) }, (_, i) => `extra-${i}`)];
          slots.forEach((s) => photos.push({ ref: `progress:${e.id}:${s}`, date: e.date, source: "daily log", stage: e.stage, which: s === "start" ? "start of day" : s === "end" ? "end of day" : "extra", entry: `entry:${e.id}`, caption: t(e.description, 160) }));
        });
      }
      if ((source === "all" || source === "gallery") && !stage) {
        (await kvItems(tx, ctx.projectId, "gallery", GALLERY_FIELDS)).filter((g) => inRange(g.date, from, to)).forEach((g) => {
          photos.push({ ref: `gallery:${g.id}`, date: g.date, source: "gallery", caption: t(g.note, 200) });
        });
      }
      if ((source === "all" || source === "receipts") && !stage && ctx.tabs.includes("budget")) {
        const rows = await receiptIndex(tx, ctx.projectId);
        rows.filter((r) => inRange(r.date, from, to)).forEach((r) => {
          r.receipts.forEach((rc, i) => photos.push({ ref: `receipt:${r.id}:${i}`, date: r.date, source: "expense receipt", file_type: rc.mimeType || "", caption: t(`${r.category}: ${r.description || ""}`, 160), expense: `expense:${r.id}` }));
        });
      }
      photos.sort(byDateDesc);
      const shown = photos.slice(0, limit).map((p) => {
        cite(ctx, "photo", p.ref, `Photo ${p.date} · ${p.stage || p.source}${p.which ? ` (${p.which})` : ""}`, { date: p.date, ref: p.ref });
        return { ...p, cite: `photo:${p.ref}` };
      });
      return { total_matching: photos.length, photos: shown };
    },
  },

  get_photo_details: {
    tab: "gallery",
    description: "Details for one photo by ref: date, stage, the daily-log entry it belongs to (notes, workers, AI flag), and other log entries and hiccups from the same day.",
    parameters: { type: "object", properties: { ref: { type: "string", description: "Photo ref from list_photos, e.g. progress:abc123:end" } }, required: ["ref"] },
    async run(tx, args, ctx) {
      return photoDetails(tx, args.ref, ctx);
    },
  },

  view_photo: {
    tab: "gallery",
    description: "Look at the actual image for a photo ref (it is attached for you to see), together with its details. At most 3 per question — choose the most relevant.",
    parameters: { type: "object", properties: { ref: { type: "string", description: "Photo ref, e.g. progress:abc123:end" } }, required: ["ref"] },
    async run(tx, args, ctx) {
      if (ctx.images.length >= ctx.maxPhotos) fail(`Photo limit reached (${ctx.maxPhotos} per question).`);
      const details = await photoDetails(tx, args.ref, ctx);
      const image = await loadPhoto(tx, parseRef(args.ref, ctx), ctx);
      if (!image) fail("That photo's image couldn't be found.");
      ctx.images.push({ ref: details.ref, ...image });
      return { ...details, image: "attached below" };
    },
  },

  search_documents: {
    tab: "documents",
    description: "Search the Documents tab (bills, agreements, receipts, designs) by keyword or type. Returns titles, types, dates and notes only — never the files themselves.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        type: { type: "string", enum: ["Bill", "Agreement", "Receipt", "Design", "Other"] },
        limit: { type: "integer", description: "1-25, default 10." },
      },
    },
    async run(tx, args, ctx) {
      const q = argStr(args.query), type = argStr(args.type, 20);
      const limit = argInt(args.limit, 10, 1, MAX_ROWS);
      // Same visibility rules as the Documents tab.
      const canSee = (d) => ctx.role === "owner" || d.type === "Design" || (d.type === "Agreement" ? ctx.role === "builder" : d.uploadedBy === ctx.userId);
      const docs = (await kvItems(tx, ctx.projectId, "documents", DOC_FIELDS))
        .filter(canSee)
        .filter((d) => !type || d.type === type)
        .filter((d) => !q || has([d.title, d.notes, d.type].join(" "), q))
        .sort(byDateDesc);
      const money = ctx.tabs.includes("budget");
      return {
        total_matching: docs.length,
        documents: docs.slice(0, limit).map((d) => ({
          cite: cite(ctx, "doc", d.id, `${t(d.type, 20)}: ${t(d.title, 60)}`, { date: d.date }),
          title: t(d.title, 160), type: d.type, date: d.date || "", ...(money && d.amount ? { amount: num(d.amount) } : {}), notes: t(d.notes, 300),
        })),
      };
    },
  },
};

/* ---------------------------------------------------------------------- */
/*  Photos                                                                 */
/* ---------------------------------------------------------------------- */
function parseRef(ref, ctx) {
  const r = String(ref || "").trim().replace(/^photo:/, "");
  let m = r.match(/^progress:([A-Za-z0-9_-]{1,64}):(start|end|extra-(\d{1,2}))$/);
  if (m) return { kind: "progress", id: m[1], slot: m[3] !== undefined ? null : m[2], extra: m[3] !== undefined ? Number(m[3]) : null, ref: r };
  m = r.match(/^gallery:([A-Za-z0-9_-]{1,64})$/);
  if (m) return { kind: "gallery", id: m[1], ref: r };
  m = r.match(/^receipt:([A-Za-z0-9_-]{1,64}):(\d{1,2})$/);
  if (m) {
    if (!ctx.tabs.includes("budget")) fail("Expense receipts aren't available to your role.");
    return { kind: "receipt", id: m[1], index: Number(m[2]), ref: r };
  }
  fail("Unknown photo ref. Use a ref returned by list_photos.");
}

async function receiptIndex(tx, projectId) {
  return tx`
    select e ->> 'id' as id, e ->> 'date' as date, e ->> 'category' as category, e ->> 'description' as description,
      (select coalesce(jsonb_agg(jsonb_build_object('mimeType', r ->> 'mimeType')), '[]'::jsonb)
         from jsonb_array_elements(case jsonb_typeof(e -> 'receipt') when 'array' then e -> 'receipt' when 'object' then jsonb_build_array(e -> 'receipt') else '[]'::jsonb end) r) as receipts
    from kv_store, jsonb_array_elements(case when jsonb_typeof(value) = 'array' then value else '[]'::jsonb end) e
    where project_id = ${projectId} and key = 'expenses'
      and jsonb_typeof(e -> 'receipt') in ('array', 'object')`;
}

async function photoDetails(tx, rawRef, ctx) {
  const p = parseRef(rawRef, ctx);
  const ref = p.ref;
  if (p.kind === "progress") {
    const log = await kvItems(tx, ctx.projectId, "progress", ENTRY_FIELDS);
    const e = log.find((x) => x.id === p.id);
    if (!e) fail("No daily-log entry for that photo.");
    const ok = p.slot ? (e.photoSlots || []).includes(p.slot) : p.extra < num(e.extraCount);
    if (!ok) fail("That entry has no such photo.");
    const sameDay = log.filter((x) => x.date === e.date && x.id !== e.id).map((x) => entryOut(ctx, x));
    const issues = (await kvItems(tx, ctx.projectId, "issues", ISSUE_FIELDS)).filter((i) => i.date === e.date);
    cite(ctx, "photo", ref, `Photo ${e.date} · ${e.stage} (${p.slot ? `${p.slot} of day` : "extra"})`, { date: e.date, ref });
    return {
      ref, cite: `photo:${ref}`, date: e.date, source: "daily log", stage: e.stage,
      which: p.slot === "start" ? "start of day" : p.slot === "end" ? "end of day" : "extra photo kept from that day",
      log_entry: entryOut(ctx, e),
      other_entries_same_day: sameDay,
      hiccups_same_day: issues.map((i) => ({ cite: cite(ctx, "issue", i.id, `Hiccup ${i.date}: ${t(i.issue, 60)}`, { date: i.date }), issue: t(i.issue), status: i.status || "Open" })),
    };
  }
  if (p.kind === "gallery") {
    const g = (await kvItems(tx, ctx.projectId, "gallery", GALLERY_FIELDS)).find((x) => x.id === p.id);
    if (!g) fail("No gallery photo with that ref.");
    const log = (await kvItems(tx, ctx.projectId, "progress", ENTRY_FIELDS)).filter((x) => x.date === g.date);
    cite(ctx, "photo", ref, `Gallery photo ${g.date}`, { date: g.date, ref });
    return { ref, cite: `photo:${ref}`, date: g.date, source: "gallery", earlier_ai_note: t(g.note, 600), log_entries_same_day: log.map((x) => entryOut(ctx, x)) };
  }
  const r = (await receiptIndex(tx, ctx.projectId)).find((x) => x.id === p.id);
  if (!r || p.index >= r.receipts.length) fail("No such receipt.");
  cite(ctx, "photo", ref, `Receipt ${r.date} · ${t(r.category, 30)}`, { date: r.date, ref });
  return { ref, cite: `photo:${ref}`, date: r.date, source: "expense receipt", expense: cite(ctx, "expense", r.id, `${r.date} · ${t(r.category, 30)}`, { date: r.date }), description: t(`${r.category}: ${r.description || ""}`, 200) };
}

const MAX_IMAGE_B64 = 3_500_000;
async function loadPhoto(tx, p, ctx) {
  let data = null, mimeType = "image/jpeg";
  if (p.kind === "progress") {
    const path = p.slot ? [p.slot] : ["extra", String(p.extra)];
    const rows = await tx`select value #>> ${tx.array(path)}::text[] as data from kv_store where project_id = ${ctx.projectId} and key = ${"progress-photos-" + p.id}`;
    data = rows[0]?.data || null;
  } else if (p.kind === "gallery") {
    const rows = await tx`
      select e ->> 'b64' as data from kv_store, jsonb_array_elements(case when jsonb_typeof(value) = 'array' then value else '[]'::jsonb end) e
      where project_id = ${ctx.projectId} and key = 'gallery' and e ->> 'id' = ${p.id}`;
    data = rows[0]?.data || null;
  } else {
    const rows = await tx`
      select r ->> 'data' as data, r ->> 'mimeType' as mime
      from kv_store, jsonb_array_elements(case when jsonb_typeof(value) = 'array' then value else '[]'::jsonb end) e,
           jsonb_array_elements(case jsonb_typeof(e -> 'receipt') when 'array' then e -> 'receipt' when 'object' then jsonb_build_array(e -> 'receipt') else '[]'::jsonb end) with ordinality as x(r, n)
      where project_id = ${ctx.projectId} and key = 'expenses' and e ->> 'id' = ${p.id} and x.n = ${p.index + 1}`;
    data = rows[0]?.data || null;
    mimeType = rows[0]?.mime || "image/jpeg";
    if (!/^image\/|^application\/pdf$/.test(mimeType)) fail("That receipt isn't an image or PDF.");
  }
  if (!data) return null;
  data = String(data).replace(/^data:[^,]*,/, "");
  if (data.length > MAX_IMAGE_B64) fail("That image is too large to analyse.");
  return { data, mimeType };
}

/* ---------------------------------------------------------------------- */
/*  Public API                                                             */
/* ---------------------------------------------------------------------- */
export function toolsFor(role) {
  const tabs = tabsFor(role);
  return Object.entries(TOOLS).filter(([, d]) => tabs.includes(d.tab)).map(([name]) => name);
}

export function declarationsFor(names) {
  return names.map((name) => ({ name, description: TOOLS[name].description, parameters: TOOLS[name].parameters }));
}

// Run one tool in its own read-only transaction. Returns { ok, result } or
// { ok: false, error } — errors are safe, short messages for the AI.
export async function runTool(name, rawArgs, ctx) {
  if (!Object.prototype.hasOwnProperty.call(TOOLS, name)) return { ok: false, error: `Unknown tool "${String(name).slice(0, 40)}".` };
  if (!ctx.allowed.includes(name)) return { ok: false, error: `"${name}" isn't available to the ${ctx.role} role.` };
  const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? rawArgs : {};
  try {
    const result = await readOnly((tx) => TOOLS[name].run(tx, args, ctx));
    return { ok: true, result };
  } catch (e) {
    if (e instanceof ToolError) return { ok: false, error: e.message };
    console.error(`[agent] tool ${name} failed`, e);
    return { ok: false, error: "The database query failed." };
  }
}

export function newToolContext({ projectId, userId, role, maxPhotos }) {
  const tabs = tabsFor(role);
  return { projectId, userId, role, tabs, allowed: toolsFor(role), cites: new Map(), images: [], maxPhotos };
}

