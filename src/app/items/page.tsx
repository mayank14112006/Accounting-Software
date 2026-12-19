import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listItems, listUnits } from "@/lib/services/items.ts";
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
  const items = listItems(db, businessId);
  const units = listUnits(db, businessId);

  return (
    <ItemsClient
      initialItems={items}
      units={units}
      defaultLowStockOnly={sp.lowStockOnly === "true"}
    />
  );
}
