import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getItemStockLedger } from "@/lib/services/items.ts";
import { ItemLedgerClient } from "@/components/items/item-ledger-client";

export const dynamic = "force-dynamic";

export default async function ItemLedgerPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  let ledger;
  try {
    ledger = getItemStockLedger(db, businessId, id);
  } catch {
    notFound();
  }

  return (
    <ItemLedgerClient
      initialItem={ledger.item}
      initialMovements={ledger.movements}
    />
  );
}
