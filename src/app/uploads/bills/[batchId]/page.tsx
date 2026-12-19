import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getBillBatchDetail } from "@/lib/services/bill-import.ts";
import { listParties } from "@/lib/services/parties.ts";
import { listItems, listUnits } from "@/lib/services/items.ts";
import { BillReviewClient } from "@/components/uploads/bill-review-client";

export const dynamic = "force-dynamic";

export default async function BillReviewPage({
  params,
}: {
  params: Promise<{ batchId: string }>;
}) {
  const { batchId } = await params;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  let detail;
  try {
    detail = getBillBatchDetail(db, businessId, batchId);
  } catch {
    notFound();
  }
  const parties = listParties(db, businessId);
  const items = listItems(db, businessId);
  const units = listUnits(db, businessId);

  return (
    <BillReviewClient
      initialBatch={detail.batch}
      initialDoc={detail.doc}
      businessStateCode={detail.businessStateCode}
      initialParties={parties}
      initialItems={items}
      units={units}
    />
  );
}
