import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listItemsPaged, listUnits } from "@/lib/services/items.ts";
import { getFeatureSwitches, listCustomFields } from "@/lib/services/customisation.ts";
import { ItemsClient } from "@/components/items/items-client";

export const dynamic = "force-dynamic";

export default async function ItemsPage({
  searchParams,
}: {
  searchParams: Promise<{ lowStockOnly?: string }>;
}) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const features = getFeatureSwitches(db, businessId);
  // While "Stock" is off there is no low-stock list to filter by.
  const lowStockOnly = features.stock && sp.lowStockOnly === "true";
  const paged = listItemsPaged(db, businessId, {
    lowStockOnly,
    page: 1,
    pageSize: 50,
    sort: "name_asc",
  });
  const units = listUnits(db, businessId);

  return (
    <ItemsClient
      initialItems={paged.rows}
      initialTotalCount={paged.totalCount}
      initialTotalPages={paged.totalPages}
      units={units}
      defaultLowStockOnly={lowStockOnly}
      customFields={listCustomFields(db, businessId, { level: "item" })}
      stockOn={features.stock}
      gstOn={features.gst}
    />
  );
}
