import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, getAccountByCode } from "@/lib/accounting/engine.ts";
import { isValidIsoDate } from "@/lib/accounting/dates.ts";
import {
  createPriceList,
  createScheme,
  deleteAltUnit,
  deletePriceList,
  deletePriceListRate,
  deleteScheme,
  listAltUnits,
  listPriceLists,
  listSchemes,
  resolveBillDiscount,
  resolveLinePricing,
  setAltUnit,
  setPartyPriceList,
  setPriceListActive,
  setPriceListRate,
  setSchemeActive,
} from "@/lib/services/pricing.ts";
import { apiErrorResponse, requireApiAuth, logApiAction } from "@/lib/api-utils.ts";

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "That is not a valid date.");

const bodySchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("createPriceList"), name: z.string().max(60) }),
  z.object({ action: z.literal("setPriceListActive"), id: z.string().min(1), isActive: z.boolean() }),
  z.object({ action: z.literal("deletePriceList"), id: z.string().min(1) }),
  z.object({
    action: z.literal("setRate"),
    priceListId: z.string().min(1),
    itemId: z.string().min(1, "Choose an item."),
    minQtyMilli: z.number().int().min(0),
    rateTenK: z.number().int().positive("Enter a rate greater than zero."),
  }),
  z.object({ action: z.literal("deleteRate"), id: z.string().min(1) }),
  z.object({ action: z.literal("setPartyPriceList"), partyId: z.string().min(1, "Choose a party."), priceListId: z.string().nullable() }),
  z.object({
    action: z.literal("createScheme"),
    name: z.string().max(60),
    kind: z.enum(["free_qty", "percent_off", "bill_discount"]),
    itemId: z.string().optional().nullable(),
    buyQtyMilli: z.number().int().min(0).optional(),
    freeQtyMilli: z.number().int().min(0).optional(),
    percentBps: z.number().int().min(0).max(10000).optional(),
    minBillPaise: z.number().int().min(0).optional(),
    startDate: isoDate,
    endDate: isoDate,
  }),
  z.object({ action: z.literal("setSchemeActive"), id: z.string().min(1), isActive: z.boolean() }),
  z.object({ action: z.literal("deleteScheme"), id: z.string().min(1) }),
  z.object({ action: z.literal("setAltUnit"), itemId: z.string().min(1), unitId: z.string().min(1, "Choose a unit."), baseQtyMilli: z.number().int().positive() }),
  z.object({ action: z.literal("deleteAltUnit"), id: z.string().min(1), itemId: z.string().min(1) }),
]);

/** Suggested rate, discount and free quantity for one sale line; or an item's alternate units. */
export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const sp = req.nextUrl.searchParams;
    const itemId = sp.get("itemId");
    if (sp.get("view") === "altUnits" && itemId) {
      return NextResponse.json({ altUnits: listAltUnits(db, businessId, itemId) });
    }
    if (sp.get("view") === "setup") {
      return NextResponse.json({ priceLists: listPriceLists(db, businessId), schemes: listSchemes(db, businessId) });
    }
    const date = isoDate.parse(sp.get("date") ?? "");
    if (sp.get("view") === "billDiscount") {
      const found = resolveBillDiscount(db, businessId, { date, taxablePaise: Math.max(0, Number(sp.get("taxablePaise") ?? "0") || 0) });
      // A bill discount is taken off below the items and goes to the Discount Allowed ledger.
      return NextResponse.json({
        billDiscount: found ? { ...found, accountId: getAccountByCode(db, businessId, "DISCOUNT_ALLOWED").id } : null,
      });
    }
    if (!itemId) return NextResponse.json({ error: "Choose an item." }, { status: 400 });
    return NextResponse.json({
      pricing: resolveLinePricing(db, businessId, {
        partyId: sp.get("partyId"),
        itemId,
        qtyMilli: Math.max(0, Number(sp.get("qtyMilli") ?? "0") || 0),
        date,
      }),
      altUnits: listAltUnits(db, businessId, itemId),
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
    switch (body.action) {
      case "createPriceList":
        createPriceList(db, businessId, body.name);
        break;
      case "setPriceListActive":
        setPriceListActive(db, businessId, body.id, body.isActive);
        break;
      case "deletePriceList":
        deletePriceList(db, businessId, body.id);
        break;
      case "setRate":
        setPriceListRate(db, businessId, body);
        break;
      case "deleteRate":
        deletePriceListRate(db, businessId, body.id);
        break;
      case "setPartyPriceList":
        setPartyPriceList(db, businessId, body.partyId, body.priceListId);
        break;
      case "createScheme":
        createScheme(db, businessId, body);
        break;
      case "setSchemeActive":
        setSchemeActive(db, businessId, body.id, body.isActive);
        break;
      case "deleteScheme":
        deleteScheme(db, businessId, body.id);
        break;
      case "setAltUnit":
        setAltUnit(db, businessId, body);
        return NextResponse.json({ altUnits: listAltUnits(db, businessId, body.itemId) });
      case "deleteAltUnit":
        deleteAltUnit(db, businessId, body.id);
        return NextResponse.json({ altUnits: listAltUnits(db, businessId, body.itemId) });
    }
    return NextResponse.json({ priceLists: listPriceLists(db, businessId), schemes: listSchemes(db, businessId) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Each action below is written to the edit log once it has succeeded. */
const ACTION_WORDS: Record<string, string> = { createPriceList: "Price list added", setPriceListActive: "Price list switched on or off", deletePriceList: "Price list removed", setRate: "Price list rate set", deleteRate: "Price list rate removed", setPartyPriceList: "Price list chosen for a party", createScheme: "Scheme added", setSchemeActive: "Scheme switched on or off", deleteScheme: "Scheme removed", setAltUnit: "Pack unit set on an item", deleteAltUnit: "Pack unit removed from an item" };

export async function POST(req: NextRequest) {
  const copy = req.clone() as NextRequest;
  const res = await handlePost(req);
  if (res.status < 300) await logApiAction(new NextRequest(copy), "pricing", ACTION_WORDS);
  return res;
}
