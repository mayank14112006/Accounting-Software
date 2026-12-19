import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listVouchers } from "@/lib/services/vouchers.ts";
import { VoucherRegisterClient } from "@/components/vouchers/voucher-register-client";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default function PurchasesPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const vouchers = listVouchers(db, businessId, {
    types: ["purchase", "debit_note"],
  });

  return (
    <VoucherRegisterClient
      title={en.vouchers.purchasesTitle}
      initialVouchers={vouchers}
      defaultNewType="purchase"
      allowedTypes={["purchase", "debit_note"]}
    />
  );
}
