import { Suspense } from "react";
import { getControlDb } from "@/db/index.ts";
import { hasTeamUsers } from "@/lib/team.ts";
import { ensureDefaultWorkspace } from "@/lib/accounting/engine.ts";
import { isOwnerPasswordSet } from "@/lib/auth.ts";
import { LoginClient } from "@/components/auth/login-client";

export const dynamic = "force-dynamic";

export default function LoginPage() {
  const db = getControlDb();
  const workspace = ensureDefaultWorkspace(db);
  const needsSetup = !isOwnerPasswordSet(db, workspace.businessId);

  return (
    <Suspense>
      <LoginClient needsSetup={needsSetup} hasTeam={hasTeamUsers(db)} businessName={workspace.businessName} />
    </Suspense>
  );
}
