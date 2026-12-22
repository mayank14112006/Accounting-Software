import { pageActor } from "@/lib/request-context.ts";
import { can, permissionForVoucherType } from "@/lib/permissions.ts";
import { getApprovalSettings } from "@/lib/services/approvals.ts";
import { listCustomFields } from "@/lib/services/customisation.ts";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getBillBatchDetail, listRecentBillBatches } from "@/lib/services/bill-import.ts";
import { listPartiesPaged } from "@/lib/services/parties.ts";
import { listItemsPaged, listUnits } from "@/lib/services/items.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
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

  const parties = listPartiesPaged(db, businessId, { page: 1, pageSize: 25 }).rows;
  const items = listItemsPaged(db, businessId, { page: 1, pageSize: 25 }).rows;
  const units = listUnits(db, businessId);
  const purchaseAccounts = listAccountsForPicker(db, businessId, {
    context: "purchase_line",
    limit: 25,
  });
  const salesAccounts = listAccountsForPicker(db, businessId, {
    context: "sales_line",
    limit: 25,
  });
  const gstRateConfig = getGstRateSettings(db, businessId);
  const queueBatches = listRecentBillBatches(db, businessId).map((b) => ({
    id: b.id,
    fileName: b.fileName,
    status: b.status,
  }));

  return (
    <BillReviewClient
      initialBatch={detail.batch}
      initialDoc={detail.doc}
      businessStateCode={detail.businessStateCode}
      initialParties={parties.map((p) => ({
        id: p.id,
        name: p.name,
        stateCode: p.stateCode,
      }))}
      initialItems={items.map((i) => ({
        id: i.id,
        name: i.name,
        hsnSac: i.hsnSac,
        gstRateBps: i.gstRateBps,
        baseUnitId: i.baseUnitId,
        purchaseRateTenK: i.purchaseRateTenK,
        saleRateTenK: i.saleRateTenK,
      }))}
      initialPurchaseAccounts={purchaseAccounts}
      initialSalesAccounts={salesAccounts}
      gstRateConfig={gstRateConfig}
      units={units.map((u) => ({ id: u.id, code: u.code, name: u.name }))}
      queueBatches={queueBatches}
      canPostTypes={(() => {
        const actor = pageActor();
        const needing = getApprovalSettings(db, businessId).voucherTypes;
        return (["purchase", "sales"] as const).filter((t) => actor.role !== "viewer" && can(actor, permissionForVoucherType(t)) && (can(actor, "approve") || !needing.includes(t)));
      })()}
      ownFields={{
        purchase: { header: listCustomFields(db, businessId, { level: "voucher_header", voucherType: "purchase" }), line: listCustomFields(db, businessId, { level: "voucher_line", voucherType: "purchase" }) },
        sales: { header: listCustomFields(db, businessId, { level: "voucher_header", voucherType: "sales" }), line: listCustomFields(db, businessId, { level: "voucher_line", voucherType: "sales" }) },
      }}
    />
  );
}
