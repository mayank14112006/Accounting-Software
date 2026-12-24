import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { can } from "@/lib/permissions.ts";
import { pageActor } from "@/lib/request-context.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { AlertsClient } from "@/components/insights/alerts-client";

export const dynamic = "force-dynamic";

export default async function AlertsPage({ searchParams }: { searchParams: Promise<{ kind?: string }> }) {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const features = getFeatureSwitches(db, businessId);
  if (!features.insights) return <SwitchedOff feature="insights" />;
  const { kind } = await searchParams;
  const actor = pageActor();
  return <AlertsClient initialKind={kind ?? null} canManage={can(actor, "settings") && actor.role !== "viewer"} gettingPaidOn={features.gettingPaid} />;
}
