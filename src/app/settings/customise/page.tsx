import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getCustomiseSettings } from "@/lib/services/customisation.ts";
import { CustomiseClient } from "@/components/settings/customise-client";

export const dynamic = "force-dynamic";

export default async function SettingsCustomisePage({ searchParams }: { searchParams: Promise<{ tab?: string }> }) {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const { tab } = await searchParams;
  return <CustomiseClient initial={getCustomiseSettings(db, businessId)} initialTab={tab === "features" ? "features" : undefined} />;
}
