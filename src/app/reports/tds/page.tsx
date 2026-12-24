import { SwitchedOff } from "@/components/ui/switched-off";
import { pageActor } from "@/lib/request-context.ts";
import { postingRefusal } from "@/lib/services/approvals.ts";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCurrentFyDatesIST, getTodayIST } from "@/lib/accounting/dates.ts";
import { getTcsReport, getTdsReport, listTdsSections } from "@/lib/services/tds.ts";
import { notFound } from "next/navigation";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { TdsClient } from "@/components/reports/tds-client";

export const dynamic = "force-dynamic";

export default async function TdsPage({ searchParams }: { searchParams: Promise<{ fromDate?: string; toDate?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).tds) return <SwitchedOff feature="tds" />;
  const fy = getCurrentFyDatesIST();
  const isDate = (s?: string) => (s && /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : undefined);
  const fromDate = isDate(sp.fromDate) ?? fy.startDate;
  const toDate = isDate(sp.toDate) ?? fy.endDate;
  return (
    <TdsClient
      key={`${fromDate}-${toDate}`}
      today={getTodayIST()}
      fromDate={fromDate}
      toDate={toDate}
      initialSections={listTdsSections(db, businessId)}
      tds={getTdsReport(db, businessId, fromDate, toDate)}
      tcs={getTcsReport(db, businessId, fromDate, toDate)}
      recordNotes={{
        // TDS we deducted is recorded with a payment; TDS a customer deducted with a receipt.
        deducted_by_us: postingRefusal(db, businessId, pageActor(), ["payment"]),
        deducted_by_customer: postingRefusal(db, businessId, pageActor(), ["receipt"]),
      }}
    />
  );
}
