import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import {
  getCounterDaySummary,
  getCounterSettings,
  holdCounterBill,
  listHeldBills,
  postCounterSale,
  removeHeldBill,
  saveCounterSettings,
} from "@/lib/services/counter.ts";
import { apiErrorResponse, assertCan, assertMayPostWithoutApproval, requestActor, requireApiAuth, logApiAction } from "@/lib/api-utils.ts";
import { counterActionPermission } from "@/lib/permissions.ts";
import { assertRoleLimits } from "@/lib/services/role-limits.ts";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "That is not a valid date.");

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("sale"),
    counterName: z.string().min(1).max(30),
    saleDate: isoDate,
    partyId: z.string().optional().nullable(),
    cashPaise: z.number().int().min(0),
    cardPaise: z.number().int().min(0),
    upiPaise: z.number().int().min(0),
    idempotencyKey: z.string().max(80).optional().nullable(),
    confirmNegativeStock: z.boolean().optional(),
    lines: z
      .array(
        z.object({
          itemId: z.string().min(1),
          qtyMilli: z.number().int().positive(),
          rateTenK: z.number().int().min(0),
          discountPaise: z.number().int().min(0).optional(),
          gstRateBps: z.number().int().min(0).max(10000),
          isTaxInclusive: z.boolean().optional(),
        })
      )
      .min(1, "Add at least one item.")
      .max(200),
  }),
  z.object({ action: z.literal("hold"), counterName: z.string().min(1).max(30), label: z.string().max(40).optional(), payload: z.unknown() }),
  z.object({ action: z.literal("removeHeld"), id: z.string().min(1) }),
  z.object({
    action: z.literal("saveSettings"),
    cardAccountId: z.string().nullable().optional(),
    upiAccountId: z.string().nullable().optional(),
    counters: z.array(z.string().max(30)).max(20).optional(),
  }),
]);

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const date = req.nextUrl.searchParams.get("date");
    return NextResponse.json({
      settings: getCounterSettings(db, businessId),
      held: listHeldBills(db, businessId),
      summary: getCounterDaySummary(db, businessId, date && isValidIsoDate(date) ? date : getTodayIST()),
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
    assertCan(counterActionPermission(body.action));
    if (body.action === "sale") {
      assertMayPostWithoutApproval(db, businessId, ["sales", "receipt"]);
      assertRoleLimits(db, businessId, requestActor(), { voucherType: "sales", voucherDate: body.saleDate, lines: body.lines }, getTodayIST());
      return NextResponse.json({ sale: postCounterSale(db, businessId, body) }, { status: 201 });
    }
    if (body.action === "hold") holdCounterBill(db, businessId, { ...body, payload: body.payload ?? {} });
    else if (body.action === "removeHeld") removeHeldBill(db, businessId, body.id);
    else saveCounterSettings(db, businessId, body);
    return NextResponse.json({ settings: getCounterSettings(db, businessId), held: listHeldBills(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Each action below is written to the edit log once it has succeeded. */
const ACTION_WORDS: Record<string, string> = { saveSettings: "Counter billing ledgers changed" };

export async function POST(req: NextRequest) {
  const copy = req.clone() as NextRequest;
  const res = await handlePost(req);
  if (res.status < 300) await logApiAction(new NextRequest(copy), "counter", ACTION_WORDS);
  return res;
}
