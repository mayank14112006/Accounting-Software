import type { AppDb } from "@/db/index.ts";
import { getAccountLedger, getAccountsByGroupCodes } from "../accounting/engine.ts";
import { toSignedDrMinusCr } from "../accounting/money.ts";
import { listItems } from "./items.ts";
import { listParties } from "./parties.ts";

export interface DashboardSummary {
  moneyToCollectPaise: number;
  moneyToPayPaise: number;
  cashAndBankPaise: number;
  stockValuePaise: number;
  totalParties: number;
  customerCount: number;
  supplierCount: number;
  totalItems: number;
  lowStockCount: number;
}

export function getDashboardSummary(db: AppDb, businessId: string): DashboardSummary {
  const parties = listParties(db, businessId);
  let moneyToCollectPaise = 0;
  let moneyToPayPaise = 0;
  let customerCount = 0;
  let supplierCount = 0;

  for (const p of parties) {
    if (p.type === "customer" || p.type === "both") customerCount += 1;
    if (p.type === "supplier" || p.type === "both") supplierCount += 1;
    const signed = toSignedDrMinusCr(p.balancePaise, p.balanceSide);
    if (signed > 0) {
      moneyToCollectPaise += signed;
    } else if (signed < 0) {
      moneyToPayPaise += -signed;
    }
  }

  const cashBankAccounts = getAccountsByGroupCodes(db, businessId, [
    "CASH_IN_HAND",
    "BANK_ACCOUNTS",
  ]);
  let cashAndBankPaise = 0;
  for (const acc of cashBankAccounts) {
    const ledger = getAccountLedger(db, { businessId, accountId: acc.id });
    cashAndBankPaise += toSignedDrMinusCr(ledger.closingBalancePaise, ledger.closingBalanceSide);
  }

  const items = listItems(db, businessId);
  let stockValuePaise = 0;
  let lowStockCount = 0;
  for (const item of items) {
    stockValuePaise += item.stockValuePaise;
    if (item.isLowStock) lowStockCount += 1;
  }

  return {
    moneyToCollectPaise,
    moneyToPayPaise,
    cashAndBankPaise,
    stockValuePaise,
    totalParties: parties.length,
    customerCount,
    supplierCount,
    totalItems: items.length,
    lowStockCount,
  };
}
