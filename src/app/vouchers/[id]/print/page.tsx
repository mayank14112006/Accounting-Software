import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getVoucherDetail } from "@/lib/services/vouchers.ts";
import { InvoicePrintClient } from "@/components/vouchers/invoice-print-client";

export const dynamic = "force-dynamic";

export default async function VoucherPrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);

  let detail;
  try {
    detail = getVoucherDetail(db, businessId, id);
  } catch {
    notFound();
  }

  return (
    <InvoicePrintClient
      voucher={detail.voucher}
      business={detail.business}
      party={detail.party}
      lines={detail.lines}
    />
  );
}
