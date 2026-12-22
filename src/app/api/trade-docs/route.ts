import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { isValidIsoDate } from "@/lib/accounting/dates.ts";
import {
  TRADE_DOC_META,
  TRADE_DOC_TYPES,
  getTradeDoc,
  cancelTradeDoc,
  createTradeDoc,
  listTradeDocsPaged,
  setTradeDocClosed,
} from "@/lib/services/trade-docs.ts";
import { apiErrorResponse, assertCanTradeSide, requireApiAuth, logApiAction } from "@/lib/api-utils.ts";

const docType = z.enum(TRADE_DOC_TYPES);
const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "That is not a valid date.");

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("create"),
    docType,
    docDate: isoDate,
    partyId: z.string().min(1, "Choose a party."),
    sourceDocId: z.string().optional().nullable(),
    validUntil: isoDate.optional().nullable(),
    narration: z.string().max(500).optional().nullable(),
    lines: z
      .array(
        z.object({
          itemId: z.string().optional().nullable(),
          description: z.string().max(300).optional().nullable(),
          qtyMilli: z.number().int().positive(),
          rateTenK: z.number().int().min(0),
          discountPaise: z.number().int().min(0).optional(),
          gstRateBps: z.number().int().min(0).max(10000),
        })
      )
      .min(1, "Add at least one line.")
      .max(200),
  }),
  z.object({ action: z.literal("cancel"), id: z.string().min(1) }),
  z.object({ action: z.literal("setClosed"), id: z.string().min(1), closed: z.boolean() }),
]);

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const sp = req.nextUrl.searchParams;
    const type = docType.parse(sp.get("docType") ?? "sales_order");
    assertCanTradeSide(TRADE_DOC_META[type].side);
    return NextResponse.json(
      listTradeDocsPaged(db, businessId, {
        docType: type,
        page: Number(sp.get("page") ?? "1") || 1,
        pageSize: Number(sp.get("pageSize") ?? "50") || 50,
        search: sp.get("search") ?? undefined,
        status: sp.get("status") === "pending" ? "pending" : "all",
      })
    );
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
    // Stage 8: sales-side and purchase-side documents each need their own access.
    assertCanTradeSide(TRADE_DOC_META[body.action === "create" ? body.docType : getTradeDoc(db, businessId, body.id).docType].side);
    if (body.action === "create") {
      return NextResponse.json({ doc: createTradeDoc(db, businessId, body) }, { status: 201 });
    }
    if (body.action === "cancel") return NextResponse.json({ doc: cancelTradeDoc(db, businessId, body.id) });
    return NextResponse.json({ doc: setTradeDocClosed(db, businessId, body.id, body.closed) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Each action below is written to the edit log once it has succeeded. */
const ACTION_WORDS: Record<string, string> = { create: "Quotation, order, challan or goods receipt made", cancel: "Quotation, order, challan or goods receipt cancelled", setClosed: "Order closed or reopened" };

export async function POST(req: NextRequest) {
  const copy = req.clone() as NextRequest;
  const res = await handlePost(req);
  if (res.status < 300) await logApiAction(new NextRequest(copy), "trade_document", ACTION_WORDS);
  return res;
}
