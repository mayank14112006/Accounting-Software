import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { listVouchersPaged } from "@/lib/services/vouchers.ts";
import { VoucherRegisterClient } from "@/components/vouchers/voucher-register-client";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default function VouchersPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const paged = listVouchersPaged(db, businessId, { page: 1, pageSize: 50, sort: "date_desc" });

  return (
    <VoucherRegisterClient
      title={en.vouchers.title}
      initialVouchers={paged.rows}
      initialTotalCount={paged.totalCount}
      initialTotalPages={paged.totalPages}
      defaultNewType="receipt"
    />
  );
}
