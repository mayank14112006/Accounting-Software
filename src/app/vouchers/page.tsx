import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace, type VoucherType } from "@/lib/accounting/engine.ts";
import { VOUCHER_TYPES } from "@/db/schema/accounting.ts";
import { pageActor } from "@/lib/request-context.ts";
import { can, permissionForVoucherType } from "@/lib/permissions.ts";
import { listVouchersPaged } from "@/lib/services/vouchers.ts";
import { VoucherRegisterClient } from "@/components/vouchers/voucher-register-client";
import { en } from "@/lib/i18n/en";

export const dynamic = "force-dynamic";

export default function VouchersPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  // Stage 8: a person sees, and can start, only the kinds of voucher they have access to.
  const actor = pageActor();
  const mine = VOUCHER_TYPES.filter((t) => can(actor, permissionForVoucherType(t))) as VoucherType[];
  const limited = mine.length !== VOUCHER_TYPES.length;
  const paged = listVouchersPaged(db, businessId, { page: 1, pageSize: 50, sort: "date_desc", types: limited ? mine : undefined });
  const newType = (["receipt", "payment", "journal", "sales", "purchase"] as VoucherType[]).find((t) => mine.includes(t)) ?? "receipt";

  return (
    <VoucherRegisterClient
      title={en.vouchers.title}
      initialVouchers={paged.rows}
      initialTotalCount={paged.totalCount}
      initialTotalPages={paged.totalPages}
      defaultNewType={newType}
      allowedTypes={limited ? mine : undefined}
    />
  );
}
