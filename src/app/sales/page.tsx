import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listVouchers } from "@/lib/services/vouchers.ts";
import { VoucherRegisterClient } from "@/components/vouchers/voucher-register-client";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default function SalesPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const vouchers = listVouchers(db, businessId, {
    types: ["sales", "bill_of_supply", "credit_note"],
  });

  return (
    <VoucherRegisterClient
      title={en.vouchers.salesTitle}
      initialVouchers={vouchers}
      defaultNewType="sales"
      allowedTypes={["sales", "bill_of_supply", "credit_note"]}
    />
  );
}
