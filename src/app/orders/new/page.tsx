import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
import { TRADE_DOC_TYPES, getTradeDoc, type TradeDocType } from "@/lib/services/trade-docs.ts";
import { OrderFormClient } from "@/components/orders/order-form-client";

export const dynamic = "force-dynamic";

export default async function NewOrderPage({ searchParams }: { searchParams: Promise<{ type?: string; from?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).orders) notFound();
  const docType: TradeDocType = (TRADE_DOC_TYPES as readonly string[]).includes(sp.type ?? "") ? (sp.type as TradeDocType) : "sales_order";

  let source = null;
  if (sp.from) {
    try {
      source = getTradeDoc(db, businessId, sp.from);
    } catch {
      notFound();
    }
  }

  return (
    <OrderFormClient
      docType={docType}
      gstRateConfig={getGstRateSettings(db, businessId)}
      source={
        source
          ? {
              id: source.id,
              docNumber: source.docNumber,
              partyId: source.partyId,
              partyName: source.partyName,
              lines: source.lines
                .filter((l) => l.pendingQtyMilli > 0)
                .map((l) => ({
                  itemId: l.itemId,
                  itemName: l.itemName,
                  description: l.description,
                  qtyMilli: l.pendingQtyMilli,
                  rateTenK: l.rateTenK,
                  // The discount is carried forward in proportion to the quantity still pending.
                  discountPaise: Math.round((l.discountPaise * l.pendingQtyMilli) / l.qtyMilli),
                  gstRateBps: l.gstRateBps,
                })),
            }
          : null
      }
    />
  );
}
