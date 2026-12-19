import { getDb } from "@/db/index.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  getBusinessProfile,
  listPeriodLocks,
  listRecentAuditLogs,
  listUsers,
} from "@/lib/services/settings.ts";
import { SettingsClient } from "@/components/settings/settings-client";

export const dynamic = "force-dynamic";

export default function SettingsPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const business = getBusinessProfile(db, businessId);
  const locks = listPeriodLocks(db, businessId);
  const logs = listRecentAuditLogs(db, businessId, 100);
  const users = listUsers(db, businessId);

  return (
    <SettingsClient
      initialBusiness={business}
      initialLocks={locks}
      initialLogs={logs}
      initialUsers={users}
    />
  );
}
