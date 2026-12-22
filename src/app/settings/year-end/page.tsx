import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { listFinancialYears } from "@/lib/services/year-end.ts";
import { YearEndClient } from "@/components/settings/year-end-client";

export const dynamic = "force-dynamic";

export default function YearEndPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  return <YearEndClient initialYears={listFinancialYears(db, businessId, getTodayIST())} />;
}
