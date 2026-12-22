import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listPartiesPaged } from "@/lib/services/parties.ts";
import { getFeatureSwitches, listCustomFields } from "@/lib/services/customisation.ts";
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
  const defaultTypeFilter =
    sp.type === "customer" || sp.type === "supplier" ? sp.type : "all";
  const paged = listPartiesPaged(db, businessId, {
    type: defaultTypeFilter === "all" ? undefined : defaultTypeFilter,
    page: 1,
    pageSize: 50,
    sort: "name_asc",
  });

  return (
    <PartiesClient
      initialParties={paged.rows}
      initialTotalCount={paged.totalCount}
      initialTotalPages={paged.totalPages}
      defaultTypeFilter={defaultTypeFilter}
      customFields={listCustomFields(db, businessId, { level: "party" })}
      gstOn={getFeatureSwitches(db, businessId).gst}
    />
  );
}
