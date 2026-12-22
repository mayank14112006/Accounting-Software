import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listPriceLists, listSchemes } from "@/lib/services/pricing.ts";
import { PricingClient } from "@/components/settings/pricing-client";

export const dynamic = "force-dynamic";

export default function PricingSettingsPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  return <PricingClient initialPriceLists={listPriceLists(db, businessId)} initialSchemes={listSchemes(db, businessId)} />;
}
