import { sqliteOf, type AppDb } from "@/db/index.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { newId, writeAuditLog, type VoucherType } from "../accounting/engine.ts";
import { ConflictError, NotFoundError, ValidationError } from "../accounting/errors.ts";
import { can, permissionForVoucherType, type Actor, type Permission } from "../permissions.ts";
import { createVoucherSchema, postVoucherBody, type CreateVoucherBody } from "./voucher-api.ts";

/**
 * Approval before posting. The owner chooses which kinds of voucher need it. A person without
 * the "approve" permission who saves such a voucher only files a request: nothing reaches the
 * books, the stock or the party's account until an approver accepts it. On acceptance the saved
 * request is posted through the same function as a direct save, so every check runs again.
 */

const APPROVALS_KEY = "approvals";

/** The kinds of voucher that can be put behind approval, with the names shown on screen. */
export const APPROVAL_VOUCHER_TYPES: Array<{ type: VoucherType; label: string }> = [
  { type: "sales", label: "Sales invoices" },
  { type: "bill_of_supply", label: "Bills of supply" },
  { type: "credit_note", label: "Credit notes" },
  { type: "purchase", label: "Purchase bills" },
  { type: "debit_note", label: "Debit notes" },
  { type: "receipt", label: "Receipts" },
  { type: "payment", label: "Payments" },
  { type: "journal", label: "Journals" },
  { type: "contra", label: "Contra entries" },
];

const TYPE_NAME: Record<string, string> = {
  sales: "Sales invoice",
  bill_of_supply: "Bill of supply",
  credit_note: "Credit note",
  purchase: "Purchase bill",
  debit_note: "Debit note",
  receipt: "Receipt",
  payment: "Payment",
  journal: "Journal",
  contra: "Contra entry",
};

export interface ApprovalSettings {
  /** Voucher types that need approval. Empty (the default) means approvals are off. */
  voucherTypes: VoucherType[];
}

export function getApprovalSettings(db: AppDb, businessId: string): ApprovalSettings {
  const row = sqliteOf(db).prepare("SELECT value_json AS v FROM settings WHERE business_id = ? AND key = ?").get(businessId, APPROVALS_KEY) as
    | { v: string }
    | undefined;
  if (!row) return { voucherTypes: [] };
  try {
    const parsed = JSON.parse(row.v) as { voucherTypes?: unknown };
    const allowed = new Set(APPROVAL_VOUCHER_TYPES.map((t) => t.type as string));
    const list = Array.isArray(parsed.voucherTypes) ? parsed.voucherTypes.filter((t): t is VoucherType => typeof t === "string" && allowed.has(t)) : [];
    return { voucherTypes: [...new Set(list)] };
  } catch {
    return { voucherTypes: [] };
  }
}

export function saveApprovalSettings(db: AppDb, businessId: string, input: { voucherTypes: string[] }): ApprovalSettings {
  const allowed = new Set(APPROVAL_VOUCHER_TYPES.map((t) => t.type as string));
  const bad = (input.voucherTypes ?? []).find((t) => !allowed.has(t));
  if (bad !== undefined) throw new ValidationError("Choose the kinds of voucher from the list.");
  const before = getApprovalSettings(db, businessId);
  const next: ApprovalSettings = { voucherTypes: [...new Set(input.voucherTypes)] as VoucherType[] };
  const now = new Date().toISOString();
  const sqlite = sqliteOf(db);
  const existing = sqlite.prepare("SELECT id FROM settings WHERE business_id = ? AND key = ?").get(businessId, APPROVALS_KEY) as { id: string } | undefined;
  if (existing) sqlite.prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(next), now, existing.id);
  else sqlite.prepare("INSERT INTO settings (id, business_id, key, value_json, updated_at) VALUES (?, ?, ?, ?, ?)").run(newId("set"), businessId, APPROVALS_KEY, JSON.stringify(next), now);
  writeAuditLog(db, { businessId, entityType: "settings", entityId: APPROVALS_KEY, action: "alter", oldValue: before, newValue: next });
  return next;
}

export function voucherNeedsApproval(db: AppDb, businessId: string, voucherType: string): boolean {
  return getApprovalSettings(db, businessId).voucherTypes.includes(voucherType as VoucherType);
}

class DryRunRollback extends Error {}

/**
 * Runs every check a real save would run, then undoes it. A request that could never be posted
 * (no party, stock short, date locked) is refused when it is made, not when it is approved.
 */
export function dryRunVoucher(db: AppDb, businessId: string, body: CreateVoucherBody): { amountPaise: number | null } {
  let amountPaise: number | null = null;
  try {
    db.transaction((tx) => {
      const result = postVoucherBody(tx as unknown as AppDb, businessId, { ...body, idempotencyKey: undefined }, { allowOverCreditLimit: true });
      const voucher = result.json.voucher as { grandTotalPaise?: number } | undefined;
      // What the voucher would come to, exactly as it would be posted (tax, charges and rounding included).
      if (typeof voucher?.grandTotalPaise === "number") amountPaise = voucher.grandTotalPaise;
      throw new DryRunRollback();
    });
  } catch (err) {
    if (!(err instanceof DryRunRollback)) throw err;
  }
  return { amountPaise };
}

export interface ApprovalRequest {
  id: string;
  voucherType: string;
  typeName: string;
  summary: string;
  amountPaise: number;
  status: "pending" | "approved" | "rejected";
  requestedBy: string;
  /** The person who sent it: a user's id, or "owner". Names can repeat; this cannot. */
  requestedById: string | null;
  requestedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
  decisionNote: string | null;
  voucherId: string | null;
  voucherNumber: string | null;
}

interface Row {
  id: string;
  voucher_type: string;
  summary: string;
  amount_paise: number;
  payload_json: string;
  status: string;
  requested_by: string;
  requested_by_id?: string | null;
  requested_at: string;
  decided_by: string | null;
  decided_at: string | null;
  decision_note: string | null;
  voucher_id: string | null;
  voucher_number?: string | null;
}

function toRequest(r: Row): ApprovalRequest {
  return {
    id: r.id,
    voucherType: r.voucher_type,
    typeName: TYPE_NAME[r.voucher_type] ?? "Voucher",
    summary: r.summary,
    amountPaise: r.amount_paise,
    status: r.status === "approved" || r.status === "rejected" ? r.status : "pending",
    requestedBy: r.requested_by,
    requestedById: r.requested_by_id ?? null,
    requestedAt: r.requested_at,
    decidedBy: r.decided_by,
    decidedAt: r.decided_at,
    decisionNote: r.decision_note,
    voucherId: r.voucher_id,
    voucherNumber: r.voucher_number ?? null,
  };
}

export function requestApproval(
  db: AppDb,
  businessId: string,
  input: { voucherType: string; amountPaise: number; partyId: string | null; voucherDate: string; payload: CreateVoucherBody; requestedBy: string; requestedById?: string | null }
): ApprovalRequest {
  if (!(VOUCHER_TYPES as readonly string[]).includes(input.voucherType)) throw new ValidationError("Choose a kind of voucher.");
  const sqlite = sqliteOf(db);
  const party = input.partyId ? (sqlite.prepare("SELECT name FROM parties WHERE id = ? AND business_id = ?").get(input.partyId, businessId) as { name: string } | undefined) : undefined;
  const [y, m, d] = input.voucherDate.split("-");
  const summary = `${TYPE_NAME[input.voucherType] ?? "Voucher"}${party ? ` for ${party.name}` : ""} dated ${d}/${m}/${y}`;
  // The same save sent twice (a double click) files one request, not two.
  const key = input.payload.idempotencyKey;
  if (key) {
    const dup = sqlite
      .prepare("SELECT * FROM approval_requests WHERE business_id = ? AND status = 'pending' AND json_extract(payload_json, '$.idempotencyKey') = ?")
      .get(businessId, key) as Row | undefined;
    if (dup) return toRequest(dup);
  }
  const id = newId("apr");
  sqlite
    .prepare(
      `INSERT INTO approval_requests (id, business_id, voucher_type, summary, amount_paise, payload_json, status, requested_by, requested_by_id, requested_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`
    )
    .run(id, businessId, input.voucherType, summary, input.amountPaise, JSON.stringify(input.payload), input.requestedBy, input.requestedById ?? null, new Date().toISOString());
  writeAuditLog(db, { businessId, entityType: "approval", entityId: id, action: "create", reason: `Sent for approval: ${summary}` });
  return getApproval(db, businessId, id);
}

export function getApproval(db: AppDb, businessId: string, id: string): ApprovalRequest {
  const row = sqliteOf(db)
    .prepare(
      `SELECT a.*, v.voucher_number FROM approval_requests a LEFT JOIN vouchers v ON v.id = a.voucher_id
       WHERE a.id = ? AND a.business_id = ?`
    )
    .get(id, businessId) as Row | undefined;
  if (!row) throw new NotFoundError("That approval request no longer exists.");
  return toRequest(row);
}

export function listApprovals(
  db: AppDb,
  businessId: string,
  opts: { status?: "pending" | "approved" | "rejected"; requestedBy?: string; requestedById?: string; page?: number; pageSize?: number } = {}
): { rows: ApprovalRequest[]; totalCount: number; page: number; pageSize: number; totalPages: number } {
  const pageSize = Math.min(200, Math.max(1, Math.floor(opts.pageSize ?? 50)));
  const page = Math.max(1, Math.floor(opts.page ?? 1));
  const where: string[] = ["a.business_id = ?"];
  const args: unknown[] = [businessId];
  if (opts.status) {
    where.push("a.status = ?");
    args.push(opts.status);
  }
  if (opts.requestedById) {
    where.push("a.requested_by_id = ?");
    args.push(opts.requestedById);
  }
  if (opts.requestedBy) {
    where.push("a.requested_by = ?");
    args.push(opts.requestedBy);
  }
  const sqlite = sqliteOf(db);
  const total = (sqlite.prepare(`SELECT COUNT(*) AS c FROM approval_requests a WHERE ${where.join(" AND ")}`).get(...args) as { c: number }).c;
  const rows = sqlite
    .prepare(
      `SELECT a.*, v.voucher_number FROM approval_requests a LEFT JOIN vouchers v ON v.id = a.voucher_id
       WHERE ${where.join(" AND ")} ORDER BY a.requested_at DESC, a.id LIMIT ? OFFSET ?`
    )
    .all(...args, pageSize, (page - 1) * pageSize) as Row[];
  return { rows: rows.map(toRequest), totalCount: total, page, pageSize, totalPages: Math.max(1, Math.ceil(total / pageSize)) };
}

/** The lines of a request, in plain words, for the approver to read before deciding. */
export function describeApproval(db: AppDb, businessId: string, id: string): { request: ApprovalRequest; details: Array<{ label: string; value: string }>; lines: Array<{ name: string; qty: string; rate: string }> } {
  const sqlite = sqliteOf(db);
  const row = sqlite.prepare("SELECT * FROM approval_requests WHERE id = ? AND business_id = ?").get(id, businessId) as Row | undefined;
  if (!row) throw new NotFoundError("That approval request no longer exists.");
  const body = createVoucherSchema.parse(JSON.parse(row.payload_json));
  const details: Array<{ label: string; value: string }> = [];
  const name = (table: "parties" | "accounts" | "items", rid: string | null | undefined) =>
    rid ? ((sqlite.prepare(`SELECT name FROM ${table} WHERE id = ?`).get(rid) as { name: string } | undefined)?.name ?? "") : "";
  const [y, m, d] = body.voucherDate.split("-");
  details.push({ label: "Date", value: `${d}/${m}/${y}` });
  if (body.partyId) details.push({ label: "Party", value: name("parties", body.partyId) });
  if (body.cashBankAccountId) details.push({ label: "Cash or bank", value: name("accounts", body.cashBankAccountId) });
  if (body.counterAccountId) details.push({ label: "Ledger", value: name("accounts", body.counterAccountId) });
  if (body.partyBillNo) details.push({ label: "Supplier bill no.", value: body.partyBillNo });
  if (body.narration) details.push({ label: "Narration", value: body.narration });
  const lines: Array<{ name: string; qty: string; rate: string }> = [];
  for (const l of body.lines ?? []) {
    lines.push({
      name: name("items", l.itemId) || name("accounts", l.accountId) || l.description || "Line",
      qty: (l.qtyMilli / 1000).toLocaleString("en-IN", { maximumFractionDigits: 3 }),
      rate: (l.rateTenK / 10000).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 4 }),
    });
  }
  for (const l of body.journalLines ?? []) {
    const amount = ((l.debitPaise || l.creditPaise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 });
    lines.push({ name: name("accounts", l.accountId) || name("parties", l.partyId) || "Ledger", qty: l.debitPaise ? "Debit" : "Credit", rate: amount });
  }
  return { request: toRequest(row), details, lines };
}

/**
 * Accepts or refuses a request. Accepting posts the voucher now, through every normal check; if
 * a check fails (say the stock has gone since), the request stays pending and the reason is shown.
 */
export function decideApproval(
  db: AppDb,
  businessId: string,
  id: string,
  input: { decision: "approve" | "reject"; note?: string | null; decidedBy: string }
): ApprovalRequest {
  const sqlite = sqliteOf(db);
  const row = sqlite.prepare("SELECT * FROM approval_requests WHERE id = ? AND business_id = ?").get(id, businessId) as Row | undefined;
  if (!row) throw new NotFoundError("That approval request no longer exists.");
  if (row.status !== "pending") throw new ConflictError("This request was already decided.");
  const note = (input.note ?? "").trim().slice(0, 300) || null;
  const now = new Date().toISOString();
  if (input.decision === "reject") {
    if (!note) throw new ValidationError("Write a short reason so the person knows why it was refused.");
    sqlite.prepare("UPDATE approval_requests SET status = 'rejected', decided_by = ?, decided_at = ?, decision_note = ? WHERE id = ?").run(input.decidedBy, now, note, id);
    writeAuditLog(db, { businessId, entityType: "approval", entityId: id, action: "alter", reason: `Refused: ${row.summary}. ${note}` });
    return getApproval(db, businessId, id);
  }
  const body = createVoucherSchema.parse(JSON.parse(row.payload_json));
  db.transaction((tx) => {
    const t = tx as unknown as AppDb;
    // The approver's yes covers a credit limit set to Block: that is what the request was sent for.
    const result = postVoucherBody(t, businessId, { ...body, previewWarnings: false }, { allowOverCreditLimit: true });
    const voucher = result.json.voucher as { id: string } | undefined;
    if (!voucher?.id) throw new ValidationError("This request could not be posted. Ask the person to enter it again.");
    sqliteOf(t)
      .prepare("UPDATE approval_requests SET status = 'approved', decided_by = ?, decided_at = ?, decision_note = ?, voucher_id = ? WHERE id = ?")
      .run(input.decidedBy, now, note, voucher.id, id);
    writeAuditLog(t, { businessId, entityType: "approval", entityId: id, action: "alter", reason: `Approved: ${row.summary} (entered by ${row.requested_by})` });
  });
  return getApproval(db, businessId, id);
}

/** For the menu: whether approvals are in use and how many requests are waiting. */
export function getApprovalMenuState(db: AppDb, businessId: string): { enabled: boolean; pending: number } {
  const pending = (sqliteOf(db).prepare("SELECT COUNT(*) AS c FROM approval_requests WHERE business_id = ? AND status = 'pending'").get(businessId) as { c: number }).c;
  return { enabled: getApprovalSettings(db, businessId).voucherTypes.length > 0 || pending > 0, pending };
}

const ACCESS_WORDS: Partial<Record<Permission, string>> = {
  sales: "sales bills",
  purchases: "purchase bills",
  money: "receipts and payments",
  journals: "journals",
};

/**
 * Why this person cannot post these kinds of voucher in one step, in plain words, or null when
 * they can. Screens use it to decide whether to show a posting button, so the button and the
 * address behind it (assertCan + assertMayPostWithoutApproval) always agree.
 */
export function postingRefusal(db: AppDb, businessId: string, actor: Actor, voucherTypes: readonly string[]): string | null {
  if (actor.role === "viewer") return "Your sign-in can view this but not post it.";
  for (const type of voucherTypes) {
    const needed = permissionForVoucherType(type);
    if (!can(actor, needed)) return `This needs access to ${ACCESS_WORDS[needed] ?? "this kind of entry"}.`;
  }
  if (can(actor, "approve")) return null;
  const needing = getApprovalSettings(db, businessId).voucherTypes;
  const hit = APPROVAL_VOUCHER_TYPES.find((t) => voucherTypes.includes(t.type) && needing.includes(t.type));
  return hit ? `${hit.label} need approval before they are posted, so this can be done only by someone who can approve.` : null;
}
