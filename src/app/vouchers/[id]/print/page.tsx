import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { notFound, redirect } from "next/navigation";
import { pageActor } from "@/lib/request-context.ts";
import { can, maySeeCosts, permissionForVoucherType } from "@/lib/permissions.ts";
import { withoutLineCosts } from "@/lib/services/voucher-api.ts";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getVoucherDetail } from "@/lib/services/vouchers.ts";
import { getPrintPrefs } from "@/lib/services/settings.ts";
import { getVoucherSettlement, resolvePrintTemplates } from "@/lib/services/print-templates.ts";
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
  // The same check as the voucher's own screen: only the kinds of voucher this person has.
  if (!can(pageActor(), permissionForVoucherType(detail.voucher.voucherType))) redirect("/no-access");
  const initialPrintPrefs = getPrintPrefs(db, businessId, detail.voucher.voucherType);

  return (
    <InvoicePrintClient
      voucher={detail.voucher}
      business={detail.business}
      party={detail.party}
      lines={maySeeCosts(pageActor()) ? detail.lines : withoutLineCosts(detail.lines)}
      initialPrintPrefs={initialPrintPrefs}
      savedTemplates={resolvePrintTemplates(db, businessId, detail.voucher.voucherType, detail.voucher.partyId)}
      pendingPaise={getVoucherSettlement(db, detail.voucher.id)?.pendingPaise ?? null}
      features={(({ gst, batches, godowns, discounts }) => ({ gst, batches, godowns, discounts }))(getFeatureSwitches(db, businessId))}
    />
  );
}
