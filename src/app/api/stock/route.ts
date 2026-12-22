import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import {
  createGodown,
  createGodownTransfer,
  deleteGodownTransfer,
  listBatchesForSale,
  listGodownTransfers,
  listGodowns,
  postStockCount,
  setGodownActive,
} from "@/lib/services/stock-depth.ts";
import { apiErrorResponse, assertMayPostWithoutApproval, requireApiAuth, logApiAction } from "@/lib/api-utils.ts";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "That is not a valid date.");

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("createGodown"), name: z.string().max(60) }),
  z.object({ action: z.literal("setGodownActive"), id: z.string().min(1), isActive: z.boolean() }),
  z.object({
    action: z.literal("transfer"),
    transferDate: isoDate,
    itemId: z.string().min(1, "Choose an item."),
    batchNo: z.string().max(60).optional().nullable(),
    fromGodown: z.string().min(1).max(60),
    toGodown: z.string().min(1).max(60),
    qtyMilli: z.number().int().positive("Enter a quantity greater than zero."),
    note: z.string().max(300).optional().nullable(),
  }),
  z.object({ action: z.literal("deleteTransfer"), id: z.string().min(1) }),
  z.object({
    action: z.literal("stockCount"),
    countDate: isoDate,
    note: z.string().max(300).optional().nullable(),
    counts: z.array(z.object({ itemId: z.string().min(1), countedQtyMilli: z.number().int().min(0) })).min(1).max(2000),
  }),
]);

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const sp = req.nextUrl.searchParams;
    if (sp.get("view") === "batches") {
      const itemId = sp.get("itemId");
      if (!itemId) return NextResponse.json({ error: "Choose an item." }, { status: 400 });
      const date = sp.get("date");
      return NextResponse.json({ batches: listBatchesForSale(db, businessId, itemId, date && isValidIsoDate(date) ? date : getTodayIST()) });
    }
    return NextResponse.json({
      godowns: listGodowns(db, businessId, true),
      transfers: listGodownTransfers(db, businessId, { page: Number(sp.get("page") ?? "1") || 1 }),
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

async function handlePost(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = bodySchema.parse(await req.json());
    if (body.action === "stockCount") {
      assertMayPostWithoutApproval(db, businessId, ["journal"]);
      return NextResponse.json({ result: postStockCount(db, businessId, body) }, { status: 201 });
    }
    if (body.action === "createGodown") createGodown(db, businessId, body.name);
    else if (body.action === "setGodownActive") setGodownActive(db, businessId, body.id, body.isActive);
    else if (body.action === "transfer") createGodownTransfer(db, businessId, body);
    else deleteGodownTransfer(db, businessId, body.id);
    return NextResponse.json({ godowns: listGodowns(db, businessId, true), transfers: listGodownTransfers(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Each action below is written to the edit log once it has succeeded. */
const ACTION_WORDS: Record<string, string> = { createGodown: "Godown added", setGodownActive: "Godown switched on or off", deleteTransfer: "Godown transfer taken back" };

export async function POST(req: NextRequest) {
  const copy = req.clone() as NextRequest;
  const res = await handlePost(req);
  if (res.status < 300) await logApiAction(new NextRequest(copy), "stock_setup", ACTION_WORDS);
  return res;
}
