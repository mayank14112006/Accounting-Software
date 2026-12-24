import { SwitchedOff } from "@/components/ui/switched-off";
import { chargesNoGstOnSales } from "@/lib/print/roles";
import { getBusinessProfile } from "@/lib/services/settings";
import { notFound } from "next/navigation";
import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { getTodayIST } from "@/lib/accounting/dates.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { getCounterDaySummary, getCounterSettings, listHeldBills } from "@/lib/services/counter.ts";
import { listAccountsForPicker } from "@/lib/services/vouchers.ts";
import { CounterClient } from "@/components/counter/counter-client";

export const dynamic = "force-dynamic";

export default function CounterPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  if (!getFeatureSwitches(db, businessId).counterBilling) return <SwitchedOff feature="counterBilling" />;
  const today = getTodayIST();
  const moneyAccounts = listAccountsForPicker(db, businessId)
    .filter((a) => a.groupCode === "CASH_IN_HAND" || a.groupCode === "BANK_ACCOUNTS")
    .map((a) => ({ id: a.id, name: a.name }));
  return (
    <CounterClient
      today={today}
      initialSettings={getCounterSettings(db, businessId)}
      initialHeld={listHeldBills(db, businessId)}
      initialSummary={getCounterDaySummary(db, businessId, today)}
      moneyAccounts={moneyAccounts}
      noGst={chargesNoGstOnSales(getBusinessProfile(db, businessId))}
    />
  );
}
