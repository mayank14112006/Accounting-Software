import { permissionForVoucherType } from "@/lib/permissions.ts";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import { buildGstr1, buildGstr3b } from "@/lib/compliance/gst-returns.ts";
import { buildEInvoiceJson, buildEwayBillJson } from "@/lib/compliance/einvoice.ts";
import { listTdsSections, recordTds, saveTdsSection, setupTcsCharge, tdsVoucherType } from "@/lib/services/tds.ts";
import { closeFinancialYear, listFinancialYears, reopenFinancialYear } from "@/lib/services/year-end.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { apiErrorResponse, assertCan, assertMayPostWithoutApproval, requireApiAuth, logApiAction } from "@/lib/api-utils.ts";

/** A switched-off feature is off here too, not only on the screens. */
function requireSwitch(on: boolean, name: string) {
  if (!on) throw new ValidationError(`"${name}" is switched off. Switch it on under Settings > Customise > Features.`);
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine(isValidIsoDate, "That is not a valid date.");

const bodySchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("recordTds"),
    kind: z.enum(["deducted_by_us", "deducted_by_customer"]),
    partyId: z.string().min(1, "Choose a party."),
    entryDate: isoDate,
    sectionId: z.string().min(1, "Choose a section."),
    basePaise: z.number().int().positive("Enter the amount the tax is worked out on."),
    taxPaise: z.number().int().positive().optional().nullable(),
    billReferenceId: z.string().optional().nullable(),
    idempotencyKey: z.string().max(80).optional().nullable(),
  }),
  z.object({
    action: z.literal("saveTdsSection"),
    id: z.string().optional().nullable(),
    kind: z.enum(["tds", "tcs"]),
    code: z.string().max(20),
    description: z.string().max(100),
    rateBps: z.number().int().min(0).max(5000),
    isActive: z.boolean().optional(),
  }),
  z.object({ action: z.literal("setupTcs") }),
  z.object({ action: z.literal("closeYear"), startDate: isoDate }),
  z.object({ action: z.literal("reopenYear"), startDate: isoDate }),
]);

function fileResponse(fileName: string, json: unknown) {
  return new NextResponse(JSON.stringify(json, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Disposition": `attachment; filename="${fileName}"`,
      "Cache-Control": "no-store",
    },
  });
}

/** Files for the government portals. Nothing is sent anywhere; the user downloads and uploads them. */
export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const sp = req.nextUrl.searchParams;
    const file = sp.get("file");
    const features = getFeatureSwitches(db, businessId);
    if (file === "gstr1" || file === "gstr3b") requireSwitch(features.gst, "GST");
    if (file === "einvoice" || file === "eway") requireSwitch(features.eInvoice, "e-invoice and e-way bill files");
    if (file === "gstr1") {
      const period = sp.get("period") ?? "";
      const r = buildGstr1(db, businessId, period);
      return fileResponse(`GSTR1_${period}.json`, r.json);
    }
    if (file === "gstr3b") {
      const period = sp.get("period") ?? "";
      const r = buildGstr3b(db, businessId, period);
      return fileResponse(`GSTR3B_${period}.json`, r.json);
    }
    if (file === "einvoice") {
      const r = buildEInvoiceJson(db, businessId, sp.get("voucherId") ?? "");
      return fileResponse(r.fileName, [r.json]);
    }
    if (file === "eway") {
      const mode = Number(sp.get("transMode") ?? "1");
      const r = buildEwayBillJson(db, businessId, sp.get("voucherId") ?? "", {
        distanceKm: Number(sp.get("distanceKm") ?? "0"),
        transMode: (mode === 2 || mode === 3 || mode === 4 ? mode : 1) as 1 | 2 | 3 | 4,
        vehicleNo: sp.get("vehicleNo"),
        transporterName: sp.get("transporterName"),
        transporterId: sp.get("transporterId"),
        transDocNo: sp.get("transDocNo"),
        transDocDate: sp.get("transDocDate") && isValidIsoDate(sp.get("transDocDate")!) ? sp.get("transDocDate") : null,
      });
      return fileResponse(r.fileName, r.json);
    }
    return NextResponse.json({ error: "Choose which file to make." }, { status: 400 });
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
    if (body.action === "recordTds" || body.action === "saveTdsSection" || body.action === "setupTcs") {
      requireSwitch(getFeatureSwitches(db, businessId).tds, "TDS and TCS");
    }
    switch (body.action) {
      case "recordTds":
        assertCan(permissionForVoucherType(tdsVoucherType(body.kind)));
        assertMayPostWithoutApproval(db, businessId, [tdsVoucherType(body.kind)]);
        return NextResponse.json({ entry: recordTds(db, businessId, body) }, { status: 201 });
      case "saveTdsSection":
        return NextResponse.json({ sections: saveTdsSection(db, businessId, body) });
      case "setupTcs":
        setupTcsCharge(db, businessId);
        return NextResponse.json({ sections: listTdsSections(db, businessId) });
      case "closeYear":
        closeFinancialYear(db, businessId, body.startDate, getTodayIST());
        return NextResponse.json({ years: listFinancialYears(db, businessId, getTodayIST()) });
      case "reopenYear":
        // Reopening a closed year lets its entries be changed again, so it needs that permission too.
        assertCan("editOld");
        reopenFinancialYear(db, businessId, body.startDate);
        return NextResponse.json({ years: listFinancialYears(db, businessId, getTodayIST()) });
    }
  } catch (error) {
    return apiErrorResponse(error);
  }
}

/** Each action below is written to the edit log once it has succeeded. */
const ACTION_WORDS: Record<string, string> = { saveTdsSection: "TDS section or rate changed", setupTcs: "TCS charge set up" };

export async function POST(req: NextRequest) {
  const copy = req.clone() as NextRequest;
  const res = await handlePost(req);
  if (res.status < 300) await logApiAction(new NextRequest(copy), "tds_setup", ACTION_WORDS);
  return res;
}
