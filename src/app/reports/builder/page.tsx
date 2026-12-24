import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCurrentFyDatesIST, getTodayIST } from "@/lib/accounting/dates.ts";
import { pageActor } from "@/lib/request-context.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { ReportBuilderClient } from "@/components/insights/report-builder-client";

export const dynamic = "force-dynamic";

export default function ReportBuilderPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).insights) return <SwitchedOff feature="insights" />;
  const fy = getCurrentFyDatesIST();
  const today = getTodayIST();
  return <ReportBuilderClient defaultFrom={fy.startDate} defaultTo={today < fy.endDate ? today : fy.endDate} canSave={pageActor().role !== "viewer"} />;
}
