import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCustomiseSettings } from "@/lib/services/customisation.ts";
import { CustomiseClient } from "@/components/settings/customise-client";

export const dynamic = "force-dynamic";

export default function SettingsCustomisePage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  return <CustomiseClient initial={getCustomiseSettings(db, businessId)} />;
}
