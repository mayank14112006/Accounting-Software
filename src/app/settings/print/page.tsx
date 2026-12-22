import { pageActor } from "@/lib/request-context.ts";
import { maySeeCosts } from "@/lib/permissions.ts";
import { withoutLineCosts } from "@/lib/services/voucher-api.ts";
import { desc, eq, and } from "drizzle-orm";
import { getDb } from "@/db/index.ts";
import { vouchers } from "@/db/schema/accounting.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getVoucherDetail } from "@/lib/services/vouchers.ts";
import { listCustomFields } from "@/lib/services/customisation.ts";
import {
  PRINTABLE_VOUCHER_TYPES,
  getVoucherSettlement,
  listPrintTemplates,
} from "@/lib/services/print-templates.ts";
import { PrintDesignerClient } from "@/components/settings/print-designer-client";
import type { SheetData } from "@/components/print/invoice-sheet";

export const dynamic = "force-dynamic";

export default function PrintDesignerPage() {
  const db = getDb();
  const seeCosts = maySeeCosts(pageActor());
  const { businessId } = ensureDefaultWorkspace(db);

  // The preview uses the latest real bill of each kind when there is one.
  const samples: Record<string, SheetData | null> = {};
  const headerFields: Record<string, Array<{ key: string; label: string }>> = {};
  const lineFields: Record<string, Array<{ key: string; label: string }>> = {};
  for (const t of PRINTABLE_VOUCHER_TYPES) {
    const latest = db
      .select({ id: vouchers.id })
      .from(vouchers)
      .where(and(eq(vouchers.businessId, businessId), eq(vouchers.voucherType, t), eq(vouchers.status, "posted")))
      .orderBy(desc(vouchers.voucherDate), desc(vouchers.createdAt))
      .limit(1)
      .get();
    if (latest) {
      const d = getVoucherDetail(db, businessId, latest.id);
      samples[t] = {
        voucher: d.voucher,
        business: d.business,
        party: d.party,
        lines: seeCosts ? d.lines : withoutLineCosts(d.lines),
        pendingPaise: getVoucherSettlement(db, latest.id)?.pendingPaise ?? null,
      };
    } else {
      samples[t] = null;
    }
    headerFields[t] = listCustomFields(db, businessId, { level: "voucher_header", voucherType: t }).map((f) => ({
      key: f.fieldKey,
      label: f.label,
    }));
    lineFields[t] = listCustomFields(db, businessId, { level: "voucher_line", voucherType: t }).map((f) => ({
      key: f.fieldKey,
      label: f.label,
    }));
  }

  return (
    <PrintDesignerClient
      initialTemplates={listPrintTemplates(db, businessId)}
      samples={samples}
      headerFields={headerFields}
      lineFields={lineFields}
    />
  );
}
