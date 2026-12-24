import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCurrentFyDatesIST, getTodayIST } from "@/lib/accounting/dates.ts";
import { getBudgetVsActual, listBudgetLedgers, listCostCentres } from "@/lib/services/cost-centres.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { CostCentresClient } from "@/components/insights/cost-centres-client";

export const dynamic = "force-dynamic";

export default function CostCentresPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).costCentres) return <SwitchedOff feature="costCentres" />;
  const fy = getCurrentFyDatesIST();
  return (
    <CostCentresClient
      initialCentres={listCostCentres(db, businessId, { includeInactive: true })}
      ledgers={listBudgetLedgers(db, businessId)}
      fyStart={fy.startDate}
      fyLabel={fy.label}
      budgets={getBudgetVsActual(db, businessId, fy.startDate, getTodayIST())}
    />
  );
}
