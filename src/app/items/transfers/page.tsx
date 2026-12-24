import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { listGodownTransfers, listGodowns } from "@/lib/services/stock-depth.ts";
import { GodownTransfersClient } from "@/components/items/godown-transfers-client";

export const dynamic = "force-dynamic";

export default function GodownTransfersPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).godowns) return <SwitchedOff feature="godowns" />;
  return (
    <GodownTransfersClient
      today={getTodayIST()}
      initialGodowns={listGodowns(db, businessId, true)}
      initialTransfers={listGodownTransfers(db, businessId).rows}
    />
  );
}
