import { SwitchedOff } from "@/components/ui/switched-off";
import { notFound, redirect } from "next/navigation";
import { pageActor } from "@/lib/request-context.ts";
import { can, permissionForTradeSide } from "@/lib/permissions.ts";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getGstRateSettings } from "@/lib/services/settings.ts";
import { TRADE_DOC_META, TRADE_DOC_TYPES, getTradeDoc, type TradeDocType } from "@/lib/services/trade-docs.ts";
import { getReorderSuggestions } from "@/lib/services/stock-depth.ts";
import { OrderFormClient } from "@/components/orders/order-form-client";

export const dynamic = "force-dynamic";

export default async function NewOrderPage({ searchParams }: { searchParams: Promise<{ type?: string; from?: string; reorderFor?: string }> }) {
  const sp = await searchParams;
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).orders) return <SwitchedOff feature="orders" />;
  const docType: TradeDocType = (TRADE_DOC_TYPES as readonly string[]).includes(sp.type ?? "") ? (sp.type as TradeDocType) : "sales_order";
  if (!can(pageActor(), permissionForTradeSide(TRADE_DOC_META[docType].side))) redirect("/no-access");

  let source = null;
  if (sp.from) {
    try {
      source = getTradeDoc(db, businessId, sp.from);
    } catch {
      notFound();
    }
    // The document being carried forward needs access to its own side as well.
    if (!can(pageActor(), permissionForTradeSide(TRADE_DOC_META[source.docType].side))) redirect("/no-access");
  }

  // From the reorder list: one purchase order for everything last bought from this supplier.
  let preset = null;
  if (!source && docType === "purchase_order" && sp.reorderFor) {
    const rows = getReorderSuggestions(db, businessId).filter((r) => r.lastSupplierId === sp.reorderFor && r.suggestedQtyMilli > 0);
    if (rows.length > 0) {
      preset = {
        partyId: rows[0]!.lastSupplierId!,
        partyName: rows[0]!.lastSupplierName ?? "",
        note: "Filled in from the reorder list. Change the quantities and rates as you need.",
        lines: rows.map((r) => ({
          itemId: r.itemId,
          itemName: r.itemName,
          description: r.itemName,
          qtyMilli: r.suggestedQtyMilli,
          rateTenK: r.lastPurchaseRateTenK,
          discountPaise: 0,
          gstRateBps: r.gstRateBps,
        })),
      };
    }
  }

  return (
    <OrderFormClient
      docType={docType}
      preset={preset}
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
