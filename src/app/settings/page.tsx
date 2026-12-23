import { getDb } from "@/db/index.ts";
import { pageActor } from "@/lib/request-context.ts";
import { can } from "@/lib/permissions.ts";
import { getFeatureSwitches } from "@/lib/services/customisation.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import {
  getBusinessProfile,
  listPeriodLocks,
  listRecentAuditLogs,
  listUsers,
} from "@/lib/services/settings.ts";
import { companiesMissingFiles, listCompanyFiles } from "@/lib/companies.ts";
import { SettingsClient } from "@/components/settings/settings-client";

export const dynamic = "force-dynamic";

export default function SettingsPage() {
  const db = getDb();
  const { businessId } = ensureDefaultWorkspace(db);
  const business = getBusinessProfile(db, businessId);
  const locks = listPeriodLocks(db, businessId);
  const actor = pageActor();
  const canSeeLog = can(actor, "compliance");
  const logs = canSeeLog ? listRecentAuditLogs(db, businessId, 100) : [];
  const users = listUsers(db, businessId);

  return (
    <SettingsClient
      initialBusiness={business}
      initialLocks={locks}
      initialLogs={logs}
      initialUsers={users}
      isOwner={actor.role === "owner"}
      canSeeLog={canSeeLog}
      costCentresOn={getFeatureSwitches(db, businessId).costCentres}
      companiesNotInBackup={actor.role === "owner" ? companiesMissingFiles(listCompanyFiles()).missingNames : []}
    />
  );
}
