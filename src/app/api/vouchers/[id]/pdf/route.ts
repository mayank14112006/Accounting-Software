import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { ForbiddenError, ValidationError } from "@/lib/accounting/errors.ts";
import { buildBillPdf } from "@/lib/print/bill-pdf.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getVoucherSettlement } from "@/lib/services/print-templates.ts";
import { getVoucherDetail } from "@/lib/services/vouchers.ts";
import { apiErrorResponse, requestActor, requireApiAuth } from "@/lib/api-utils.ts";
import { can, permissionForVoucherType } from "@/lib/permissions.ts";

const BILL_TYPES = new Set(["sales", "bill_of_supply", "purchase", "credit_note", "debit_note"]);

/** One bill as a PDF file, for sharing by WhatsApp or email. */
export async function GET(req: NextRequest, context: { params: Promise<{ id: string }> }) {
  const denied = requireApiAuth(req);
  if (denied) return denied;
  try {
    const { id } = await context.params;
    const db = getDb();
    const { businessId } = ensureDefaultWorkspace(db);
    if (!getFeatureSwitches(db, businessId).gettingPaid) {
      throw new ValidationError('"Getting paid" is switched off. Switch it on under Settings > Customise > Features.');
    }
    const detail = getVoucherDetail(db, businessId, id);
    if (!can(requestActor(), permissionForVoucherType(detail.voucher.voucherType))) throw new ForbiddenError();
    if (!BILL_TYPES.has(detail.voucher.voucherType)) throw new ValidationError("Only bills can be shared as a PDF.");
    const pdf = buildBillPdf({
      voucher: detail.voucher,
      business: detail.business,
      party: detail.party,
      lines: detail.lines,
      pendingPaise: getVoucherSettlement(db, id)?.pendingPaise ?? null,
    });
    const name = `${detail.voucher.voucherNumber.replace(/[^A-Za-z0-9_-]/g, "_")}.pdf`;
    return new NextResponse(new Uint8Array(pdf), {
      status: 200,
      headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
