import { NextRequest, NextResponse } from "next/server";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCurrentFyDatesIST, getTodayIST, isValidIsoDate } from "@/lib/accounting/dates.ts";
import { ValidationError } from "@/lib/accounting/errors.ts";
import { buildStatementPdf } from "@/lib/print/bill-pdf.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getBusinessProfile } from "@/lib/services/settings.ts";
import { getPartyLedger } from "@/lib/services/parties.ts";
import { listOpenBillsForParty } from "@/lib/services/vouchers.ts";
import { apiErrorResponse, requireApiAuth } from "@/lib/api-utils.ts";

/** A party's statement of account as a PDF file, for sharing by WhatsApp or email. */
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
    const sp = req.nextUrl.searchParams;
    const fy = getCurrentFyDatesIST();
    const today = getTodayIST();
    const from = sp.get("fromDate");
    const to = sp.get("toDate");
    const fromDate = from && isValidIsoDate(from) ? from : fy.startDate;
    const toDate = to && isValidIsoDate(to) ? to : today;
    if (toDate < fromDate) throw new ValidationError("The end date cannot be before the start date.");
    const { party, ledger } = getPartyLedger(db, businessId, id, { fromDate, toDate, page: 1, pageSize: 2000 });
    if (ledger.totalCount > ledger.entries.length) {
      throw new ValidationError("This statement has more than 2,000 entries. Choose a shorter period.");
    }
    const business = getBusinessProfile(db, businessId);
    const direction = party.type === "supplier" ? "payable" : "receivable";
    const pdf = buildStatementPdf({
      business,
      party,
      fromDate,
      toDate,
      openingPaise: ledger.openingBalancePaise,
      openingSide: ledger.openingBalanceSide,
      closingPaise: ledger.closingBalancePaise,
      closingSide: ledger.closingBalanceSide,
      entries: ledger.entries,
      openBills: listOpenBillsForParty(db, businessId, id, today, { direction, excludeCredits: true }).map((b) => ({
        refNumber: b.refNumber,
        refDate: b.refDate,
        dueDate: b.dueDate,
        pendingAmountPaise: b.pendingAmountPaise,
        overdueDays: b.overdueDays,
      })),
    });
    const name = `Statement_${party.name.replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 40)}.pdf`;
    return new NextResponse(new Uint8Array(pdf), {
      status: 200,
      headers: { "Content-Type": "application/pdf", "Content-Disposition": `attachment; filename="${name}"`, "Cache-Control": "no-store" },
    });
  } catch (error) {
    return apiErrorResponse(error);
  }
}
