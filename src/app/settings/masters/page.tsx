import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listUnits } from "@/lib/services/items.ts";
import { listAccountGroups, listAllLedgers } from "@/lib/services/masters.ts";
import { MastersClient } from "@/components/settings/masters-client";

export const dynamic = "force-dynamic";

export default function SettingsMastersPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  return (
    <MastersClient
      initialGroups={listAccountGroups(db, businessId)}
      initialLedgers={listAllLedgers(db, businessId)}
      initialUnits={listUnits(db, businessId)}
    />
  );
}
