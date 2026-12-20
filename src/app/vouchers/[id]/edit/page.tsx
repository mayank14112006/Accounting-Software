import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, type VoucherType } from "@/lib/accounting/engine.ts";
import { listParties } from "@/lib/services/parties.ts";
import { listItems } from "@/lib/services/items.ts";
import { getVoucherDetail, listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
import { VoucherEntryClient } from "@/components/vouchers/voucher-entry-client";

export const dynamic = "force-dynamic";

export default async function EditVoucherPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const db = getDb();
  const { businessId, stateCode } = ensureDefaultWorkspace(db);

  let detail;
  try {
    detail = getVoucherDetail(db, businessId, id);
  } catch {
    notFound();
  }
  if (detail.voucher.status === "cancelled") {
    notFound();
  }

  const gstRates = getGstRateSettings(db, businessId);
  const parties = listParties(db, businessId);
  const items = listItems(db, businessId);
  const accounts = listAccountsForPicker(db, businessId);

  return (
    <VoucherEntryClient
      initialType={detail.voucher.voucherType as VoucherType}
      businessStateCode={stateCode}
      parties={parties}
      items={items}
      accounts={accounts}
      gstRateConfig={gstRates}
      editVoucher={{
        id: detail.voucher.id,
        voucherNumber: detail.voucher.voucherNumber,
        voucherDate: detail.voucher.voucherDate,
        partyId: detail.voucher.partyId,
        placeOfSupplyStateCode: detail.voucher.placeOfSupplyStateCode,
        partyBillNo: detail.voucher.partyBillNo,
        referenceVoucherId: detail.voucher.referenceVoucherId,
        isReverseCharge: detail.voucher.isReverseCharge === 1,
        narration: detail.voucher.narration,
        grandTotalPaise: detail.voucher.grandTotalPaise,
        lines: detail.lines.map((l) => ({
          itemId: l.itemId,
          accountId: l.accountId,
          description: l.description,
          hsnSac: l.hsnSac,
          qtyMilli: l.qtyMilli,
          rateTenK: l.rateTenK,
          discountPaise: l.discountPaise,
          taxability: l.taxability,
          gstRateBps: l.gstRateBps,
          isTaxInclusive: l.isTaxInclusive === 1,
        })),
        journalLines: detail.journalLines
          .filter((j) => j.isReversal === 0)
          .map((j) => ({
            accountId: j.accountId,
            partyId: j.partyId,
            debitPaise: j.debitPaise,
            creditPaise: j.creditPaise,
          })),
      }}
    />
  );
}
