// What the AI assistant is allowed to see — one place to change it.

import { ROLE_TAB_ACCESS } from "../../src/lib/roles.js";

// Hard caps.
export const MAX_ROWS = 25;           // most items any tool returns
export const MAX_TOOL_CALLS = 5;      // per question
export const MAX_PHOTOS = 3;          // images the AI may look at per question
export const MAX_TEXT = 600;          // longest single text field sent to the AI

// The assistant sees what the person asking can see in the app — the same
// tab rules as the menu (src/lib/roles.js). A plumber asking "how much have
// we spent?" gets "not available to your role", not the numbers.
export function tabsFor(role) {
  return ROLE_TAB_ACCESS[role] || ROLE_TAB_ACCESS.other;
}

// NEVER sent to the AI, whoever asks. Tools only pick the fields they need
// (an allow-list, in tools.js), so these are excluded by construction; this
// list documents the rule and drives the text scrubbing below.
//   - People tab: phone numbers, photos (contacts aren't exposed at all)
//   - Emails of anyone
//   - Loan: account / reference details and proof files (only the
//     sanctioned / disbursed totals are shown to Budget-tab roles)
//   - Document files and the plan file (titles/types/dates only)
//   - Agreement text and builder registration details
//   - Audit log, team list, invite codes
export const NEVER_SENT = [
  "contacts.phone", "contacts.photo", "emails", "loan.entries[].proof", "loan account details",
  "documents[].attachment", "meta.planFile", "agreement.builder.*", "audit_log", "projects.invite_code",
];

// Free text (notes, descriptions) can still contain a phone number or email
// someone typed in — mask those before the AI sees them.
const PHONE = /(?:\+?\d[\d\s-]{8,}\d)/g;
const EMAIL = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
export function scrubText(s, max = MAX_TEXT) {
  if (s === null || s === undefined) return "";
  let t = String(s);
  if (t.length > 4000 && /^[A-Za-z0-9+/=\s]+$/.test(t.slice(0, 4000))) return "[file data removed]";
  t = t.replace(EMAIL, "[email removed]").replace(PHONE, (m) => (m.replace(/\D/g, "").length >= 10 ? "[phone removed]" : m));
  return t.length > max ? t.slice(0, max) + "…" : t;
}
