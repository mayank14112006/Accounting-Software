import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listVouchers } from "@/lib/services/vouchers.ts";
import { VoucherRegisterClient } from "@/components/vouchers/voucher-register-client";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default function VouchersPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const vouchers = listVouchers(db, businessId);

  return (
    <VoucherRegisterClient
      title={en.vouchers.title}
      initialVouchers={vouchers}
      defaultNewType="receipt"
    />
  );
}
