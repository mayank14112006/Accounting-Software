import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getPrintPrefs, savePrintPrefs } from "@/lib/services/settings.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

const printPrefsSchema = z.object({
  voucherType: z.string().min(1).max(40),
  template: z.enum(["a4_classic", "a4_modern", "thermal_80mm"]),
  showHsn: z.boolean(),
  showDiscount: z.boolean(),
  showTaxBreakup: z.boolean(),
  showBankQr: z.boolean(),
  headerText: z.string().max(200),
  footerText: z.string().max(300),
  watermark: z.string().max(60),
});

export async function GET(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const voucherType = req.nextUrl.searchParams.get("voucherType") || "sales";
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    return NextResponse.json({ prefs: getPrintPrefs(db, businessId, voucherType) });
  } catch (error) {
    return apiErrorResponse(error);
  }
}

export async function PUT(req: NextRequest) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    const body = printPrefsSchema.parse(await req.json());
    const { voucherType, ...prefs } = body;
    const saved = savePrintPrefs(db, businessId, voucherType, prefs);
    return NextResponse.json({ prefs: saved });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
