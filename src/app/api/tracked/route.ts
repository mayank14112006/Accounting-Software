import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb, sqliteOf } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";
import {
  issueNumbers,
  listAvailable,
  listFieldJobs,
  listItemGroups,
  listRegister,
  setItemTracking,
  trackedFieldsOfItem,
  trackedStock,
  valueHistory,
  valueState,
  withdrawNumber,
} from "@/lib/services/tracked-fields.ts";

/** Tracked fields: what an item is tracked by, the state of a typed value, pick lists, registers and stock by field. */
export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const q = req.nextUrl.searchParams;
    const view = q.get("view") ?? "item";
    const itemId = q.get("itemId") ?? "";
    const fieldKey = q.get("fieldKey") ?? "";
    const page = Math.max(1, Number.parseInt(q.get("page") ?? "1", 10) || 1);
    if (view === "state") return NextResponse.json(valueState(db, businessId, fieldKey, q.get("value") ?? "", itemId || null));
    if (view === "available") return NextResponse.json({ rows: listAvailable(db, businessId, itemId, fieldKey, { search: q.get("q") ?? "", limit: 50 }) });
    if (view === "history") return NextResponse.json({ rows: valueHistory(db, businessId, fieldKey, q.get("value") ?? "", itemId || null) });
    if (view === "register") {
      const status = q.get("status");
      return NextResponse.json(listRegister(db, businessId, fieldKey, { status: status === "free" || status === "used" ? status : undefined, search: q.get("q") ?? "", page, asOf: getTodayIST() }));
    }
    if (view === "stock") return NextResponse.json(trackedStock(db, businessId, { itemId: itemId || undefined, fieldKey: fieldKey || undefined, page }));
    if (view === "fields") return NextResponse.json({ fields: listFieldJobs(db, businessId), groups: listItemGroups(db, businessId) });
    // What one item is tracked by.
    const row = sqliteOf(db).prepare("SELECT item_group AS grp, tracked_options_json AS opts FROM items WHERE id = ? AND business_id = ?").get(itemId, businessId) as { grp: string | null; opts: string | null } | undefined;
    let lotRule = "ask";
    try {
      lotRule = (JSON.parse(row?.opts ?? "{}") as { lotRule?: string }).lotRule ?? "ask";
    } catch {
      lotRule = "ask";
    }
    return NextResponse.json({
      group: row?.grp ?? "",
      lotRule,
      groups: listItemGroups(db, businessId),
      fields: trackedFieldsOfItem(db, businessId, itemId).map((f) => ({ key: f.key, label: f.label, job: f.job, options: f.options, hasExpiry: f.hasExpiry, builtin: f.builtin, formula: f.formula, whenTyped: f.whenTyped })),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "That is not a valid date.");
const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("setItem"), itemId: z.string().min(1).max(80), group: z.string().max(60).nullable().optional(), lotRule: z.enum(["ask", "fefo", "oldest"]).optional() }),
  z.object({ action: z.literal("issue"), fieldKey: z.string().min(1).max(80), values: z.string().min(1).max(200_000), date: isoDate.optional(), partyId: z.string().max(80).nullable().optional(), note: z.string().max(200).nullable().optional() }),
  z.object({ action: z.literal("withdraw"), fieldKey: z.string().min(1).max(80), value: z.string().min(1).max(120) }),
]);

export async function POST(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = bodySchema.parse(await req.json());
    if (body.action === "setItem") {
      setItemTracking(db, businessId, body.itemId, { group: body.group, lotRule: body.lotRule });
      return NextResponse.json({ ok: true });
    }
    if (body.action === "issue") {
      return NextResponse.json(issueNumbers(db, businessId, body.fieldKey, body.values, { date: body.date ?? getTodayIST(), partyId: body.partyId ?? null, note: body.note ?? null }), { status: 201 });
    }
    withdrawNumber(db, businessId, body.fieldKey, body.value);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
