import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listParties } from "@/lib/services/parties.ts";
import { PartiesClient } from "@/components/parties/parties-client";

export const dynamic = "force-dynamic";

export default async function PartiesPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string }>;
}) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const parties = listParties(db, businessId);
  const defaultTypeFilter =
    sp.type === "customer" || sp.type === "supplier" ? sp.type : "all";

  return (
    <PartiesClient
      initialParties={parties}
      defaultTypeFilter={defaultTypeFilter}
    />
  );
}
